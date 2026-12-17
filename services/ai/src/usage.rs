//! Parsing Tinfoil `X-Tinfoil-Usage-Metrics` and pricing it under a frozen retail tariff.
//! Format (docs.tinfoil.sh proxy guide): `prompt=67,completion=42,total=109,model=gpt-oss-120b,cost_usd=0.000042`,
//! optional `cached_prompt_tokens`, `uncached_prompt_tokens`, `web_search_calls`, `other_cost_usd`. Parsed as a map.

use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Usage {
    pub prompt: i64,
    pub completion: i64,
    pub cached_prompt: Option<i64>,
    pub uncached_prompt: Option<i64>,
    pub model: String,
    pub web_search_calls: Option<i64>,
    pub other_cost_usd: Option<String>,
    pub cost_usd: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Tariff {
    pub id: String,
    pub model: String,
    pub input: i64,
    pub cached_input: Option<i64>,
    pub output: i64,
    pub max_output_tokens: i32,
}

impl Tariff {
    // Conservative binary ceilings for the catalog's 131K and 1M windows.
    fn context_limit(&self) -> Option<i64> {
        match self.model.as_str() {
            "gpt-oss-120b" => Some(131_072),
            "deepseek-v4-1-flash-1214" | "deepseek-v4-1-flash" | "glm-5-3" | "kimi-k3-1-pro" => Some(1_048_576),
            _ => None,
        }
    }

    /// Historical exposure including the old admission floor.
    pub fn hold(&self) -> Option<i64> {
        self.reservation().map(|v| v.max(crate::money::ADMISSION_MIN))
    }

    /// Current maximum priced exposure. The upstream enforces our per-generation output
    /// cap. It does not attest a smaller prompt bound, so retain both independent ceilings.
    pub fn reservation(&self) -> Option<i64> {
        let context = self.context_limit()?;
        let output = i64::from(self.max_output_tokens);
        if !(1..=context).contains(&output) || self.input <= 0 || self.output <= 0 || self.cached_input.is_some_and(|v| v < 0) {
            return None;
        }
        // Never rely on cache hits or client estimates. Admission clamps and forwards this cap.
        let input_rate = self.input.max(self.cached_input.unwrap_or(0));
        context.checked_mul(input_rate)?.checked_add(output.checked_mul(self.output)?)
    }
}

#[derive(Debug, PartialEq)]
pub enum Pricing {
    Charge(i64),
    /// Usage cannot be priced from the frozen tariff; the call must stay pending.
    Uncertain(&'static str),
}

fn fields(raw: &str) -> Result<BTreeMap<&str, &str>, &'static str> {
    let mut first = None;
    let mut m = BTreeMap::new();
    for part in raw.split(',') {
        let (k, v) = part.trim().split_once('=').ok_or("malformed_usage")?;
        if k.trim().is_empty() || v.trim().is_empty() {
            return Err("malformed_usage");
        }
        // A proxy can coalesce repeated header lines into one comma-separated
        // string. Accept only complete copies, never repeated individual fields.
        if m.contains_key(k.trim()) {
            if let Some(ref original) = first {
                if original != &m {
                    return Err("duplicate_usage_field");
                }
                m.clear();
            } else {
                first = Some(std::mem::take(&mut m));
            }
        }
        m.insert(k.trim(), v.trim());
    }
    if first.is_some_and(|original| original != m) {
        return Err("duplicate_usage_field");
    }
    Ok(m)
}

/// Compare the complete field maps, including any future fields we cannot yet price.
/// Reordering and whitespace do not change the observation. Never merge partial maps.
pub fn same_observation(a: &str, b: &str) -> bool {
    matches!((fields(a), fields(b)), (Ok(x), Ok(y)) if x == y)
}

pub fn parse(raw: &str) -> Result<Usage, &'static str> {
    let m = fields(raw)?;
    let int = |k: &str| -> Result<Option<i64>, &'static str> {
        match m.get(k) {
            None => Ok(None),
            Some(v) if !v.is_empty() && v.len() <= 15 && v.chars().all(|c| c.is_ascii_digit()) => Ok(Some(v.parse().map_err(|_| "bad_usage_number")?)),
            Some(_) => Err("bad_usage_number"),
        }
    };
    let prompt = int("prompt")?.ok_or("missing_prompt")?;
    let completion = int("completion")?.ok_or("missing_completion")?;
    if let Some(total) = int("total")? {
        if total != prompt + completion {
            return Err("usage_total_mismatch");
        }
    }
    let model = m.get("model").filter(|v| !v.is_empty()).ok_or("missing_model")?.to_string();
    Ok(Usage {
        prompt,
        completion,
        cached_prompt: int("cached_prompt_tokens")?,
        uncached_prompt: int("uncached_prompt_tokens")?,
        model,
        web_search_calls: int("web_search_calls")?,
        other_cost_usd: m.get("other_cost_usd").map(|s| s.to_string()),
        cost_usd: m.get("cost_usd").map(|s| s.to_string()),
    })
}

pub fn price(u: &Usage, t: &Tariff) -> Pricing {
    if u.model != t.model {
        return Pricing::Uncertain("usage_model_mismatch");
    }
    if t.hold().is_none() {
        return Pricing::Uncertain("unbounded_tariff");
    }
    if t.context_limit().is_some_and(|limit| u.prompt > limit) {
        return Pricing::Uncertain("prompt_exceeds_bound");
    }
    if u.web_search_calls.unwrap_or(0) > 0 {
        return Pricing::Uncertain("unpriced_web_search");
    }
    if let Some(o) = &u.other_cost_usd {
        match crate::money::parse_usd(o) {
            Some(0) => {}
            _ => return Pricing::Uncertain("unpriced_other_cost"),
        }
    }
    if u.completion > t.max_output_tokens as i64 {
        return Pricing::Uncertain("completion_exceeds_bound");
    }
    let cached = u.cached_prompt.unwrap_or(0);
    let uncached = match u.uncached_prompt {
        Some(x) => {
            if x + cached != u.prompt {
                return Pricing::Uncertain("prompt_split_mismatch");
            }
            x
        }
        None => u.prompt - cached,
    };
    if uncached < 0 {
        return Pricing::Uncertain("prompt_split_mismatch");
    }
    let cached_rate = if cached > 0 {
        match t.cached_input {
            Some(r) => r,
            // This frozen tariff predates the explicit flat input rate for GPT-OSS.
            // Require independent, exact confirmation of full-prompt wholesale cost.
            // Never derive a retail charge from the provider's USD signal.
            None if t.id == "gpt-oss-120b_tinfoil-list-2026-12-10_x2"
                && t.model == "gpt-oss-120b"
                && t.input == 300_000 && t.output == 1_200_000 && t.max_output_tokens == 8192
                && u.cost_usd.as_deref().and_then(crate::money::parse_usd)
                    == Some(u.prompt * 150_000 + u.completion * 600_000) => t.input,
            None => return Pricing::Uncertain("cached_tokens_without_cached_tariff"),
        }
    } else {
        0
    };
    let total = (uncached as i128) * (t.input as i128) + (cached as i128) * (cached_rate as i128) + (u.completion as i128) * (t.output as i128);
    match i64::try_from(total) {
        Ok(v) => Pricing::Charge(v),
        Err(_) => Pricing::Uncertain("charge_overflow"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn t() -> Tariff {
        Tariff { id: "m@1".into(), model: "gpt-oss-120b".into(), input: 300_000, cached_input: Some(30_000), output: 1_200_000, max_output_tokens: 4096 }
    }
    #[test]
    fn bounds_and_invalid_tariffs() {
        let mut tariff = t();
        assert_eq!(tariff.hold(), Some(crate::money::ADMISSION_MIN));
        tariff.cached_input = Some(3_000_000);
        assert_eq!(tariff.hold(), Some(131_072 * 3_000_000 + 4096 * tariff.output));
        tariff.cached_input = Some(i64::MAX);
        assert_eq!(tariff.hold(), None);
        tariff = t();
        tariff.max_output_tokens = 131_073;
        assert_eq!(tariff.hold(), None);
        tariff = t();
        tariff.model = "unknown".into();
        assert_eq!(tariff.hold(), None);
    }

    #[test]
    fn coalesced_metrics_must_repeat_the_entire_map() {
        let raw = "prompt=3,completion=2,total=5,model=gpt-oss-120b,cost_usd=0.00000165";
        let reordered = "model=gpt-oss-120b,cost_usd=0.00000165,prompt=3,completion=2,total=5";
        assert_eq!(parse(&format!("{raw}, {reordered},{raw}")), parse(raw));
        for invalid in [
            format!("{raw},prompt=3"),
            format!("{raw},{raw},model=gpt-oss-120b"),
            format!("{raw},{}", raw.replace("165", "166")),
            format!("{raw},{}", raw.replace("total=5,", "")),
        ] {
            assert_eq!(parse(&invalid), Err("duplicate_usage_field"));
        }
    }

    #[test]
    fn exact_1214_context_and_checked_reservation() {
        let mut tariff = t();
        tariff.model = "deepseek-v4-1-flash-1214".into();
        tariff.input = 1_200_000;
        tariff.cached_input = Some(20_000);
        tariff.output = 2_900_000;
        tariff.max_output_tokens = 8192;
        assert_eq!(tariff.reservation(), Some(1_048_576 * 1_200_000 + 8192 * 2_900_000));
        tariff.max_output_tokens = 1_048_577;
        assert_eq!(tariff.reservation(), None);
        tariff.max_output_tokens = 8192;
        tariff.model.push('x');
        assert_eq!(tariff.reservation(), None);
    }

    #[test]
    fn historical_flat_input_requires_exact_tariff_and_cost_evidence() {
        let mut tariff = t();
        tariff.id = "gpt-oss-120b_tinfoil-list-2026-12-10_x2".into();
        tariff.cached_input = None;
        tariff.max_output_tokens = 8192;
        assert_eq!(tariff.reservation(), Some(49_152_000_000));
        let u = parse("prompt=100,completion=20,model=gpt-oss-120b,cached_prompt_tokens=90,uncached_prompt_tokens=10,cost_usd=0.000027").unwrap();
        assert_eq!(price(&u, &tariff), Pricing::Charge(54_000_000));
        let unresolved = Pricing::Uncertain("cached_tokens_without_cached_tariff");
        for cost in [None, Some("0.000026999999"), Some("0.000027000001"), Some("nan")] {
            let mut changed = u.clone();
            changed.cost_usd = cost.map(String::from);
            assert_eq!(price(&changed, &tariff), unresolved);
        }
        tariff.input += 1;
        assert_eq!(price(&u, &tariff), unresolved);
        tariff.input -= 1;
        tariff.id.push('x');
        assert_eq!(price(&u, &tariff), unresolved);
    }

    #[test]
    fn parses_and_prices() {
        let u = parse("prompt=67,completion=42,total=109,model=gpt-oss-120b,cost_usd=0.000042").unwrap();
        assert_eq!(price(&u, &t()), Pricing::Charge(67 * 300_000 + 42 * 1_200_000));
        let u = parse("model=gpt-oss-120b,completion=1,prompt=10,cached_prompt_tokens=4").unwrap();
        assert_eq!(price(&u, &t()), Pricing::Charge(6 * 300_000 + 4 * 30_000 + 1_200_000));
    }
    #[test]
    fn uncertain_cases() {
        assert_eq!(price(&parse("prompt=1,completion=1,model=x").unwrap(), &t()), Pricing::Uncertain("usage_model_mismatch"));
        assert_eq!(price(&parse("prompt=1,completion=1,model=gpt-oss-120b,web_search_calls=1").unwrap(), &t()), Pricing::Uncertain("unpriced_web_search"));
        assert_eq!(price(&parse("prompt=1,completion=1,model=gpt-oss-120b,other_cost_usd=0.01").unwrap(), &t()), Pricing::Uncertain("unpriced_other_cost"));
        let mut nc = t();
        nc.cached_input = None;
        assert_eq!(price(&parse("prompt=5,completion=1,model=gpt-oss-120b,cached_prompt_tokens=2").unwrap(), &nc), Pricing::Uncertain("cached_tokens_without_cached_tariff"));
        assert!(parse("prompt=1,completion=1,total=3,model=gpt-oss-120b").is_err());
        assert!(parse("prompt=1,prompt=2,completion=1,model=gpt-oss-120b").is_err());
        assert!(parse("completion=1,model=gpt-oss-120b").is_err());
        assert!(parse("prompt=-1,completion=1,model=gpt-oss-120b").is_err());
    }
}
