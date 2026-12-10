//! Fixed-point retail money: i64 pico-USD. No floating point.

pub const PICO_PER_USD: i64 = 1_000_000_000_000;
pub const PICO_PER_CENT: i64 = PICO_PER_USD / 100;

/// Minimum available retail credit that admits a managed call (USD 0.21).
pub const ADMISSION_MIN: i64 = 21 * PICO_PER_CENT;

/// Customer top-up amounts offered (cents).
pub const TOPUP_OPTIONS_CENTS: [i64; 2] = [2500, 5000];
/// Monthly included retail allocation per verified paid period (cents).
pub const MONTHLY_INCLUDED_CENTS: i64 = 5000;

pub fn cents_to_pico(cents: i64) -> Option<i64> {
    cents.checked_mul(PICO_PER_CENT)
}

/// "USD 1.23" (rounded toward zero to the cent for display; never used for arithmetic).
pub fn display(pico: i64) -> String {
    let neg = pico < 0;
    let a = (pico as i128).abs();
    let cents = a / PICO_PER_CENT as i128;
    format!("{}USD {}.{:02}", if neg { "-" } else { "" }, cents / 100, cents % 100)
}

/// Parse a plain decimal USD string ("0.25", "12") into pico, rejecting exponents and >12 decimals.
pub fn parse_usd(s: &str) -> Option<i64> {
    let s = s.trim();
    if s.is_empty() || s.len() > 32 || s.starts_with('-') || s.starts_with('+') {
        return None;
    }
    let (whole, frac) = match s.split_once('.') {
        Some((w, f)) => (w, f),
        None => (s, ""),
    };
    if whole.is_empty() && frac.is_empty() {
        return None;
    }
    if !whole.chars().all(|c| c.is_ascii_digit()) || !frac.chars().all(|c| c.is_ascii_digit()) || frac.len() > 12 {
        return None;
    }
    let w: i64 = if whole.is_empty() { 0 } else { whole.parse().ok()? };
    let mut f = frac.to_string();
    while f.len() < 12 {
        f.push('0');
    }
    let f: i64 = f.parse().ok()?;
    w.checked_mul(PICO_PER_USD)?.checked_add(f)
}

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
pub struct Amount {
    pub pico_usd: String,
    pub display: String,
}

pub fn amount(pico: i64) -> Amount {
    Amount { pico_usd: pico.to_string(), display: display(pico) }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn gate_and_display() {
        assert_eq!(ADMISSION_MIN, 210_000_000_000);
        assert_eq!(display(ADMISSION_MIN), "USD 0.21");
        assert_eq!(display(-PICO_PER_USD), "-USD 1.00");
        assert_eq!(display(5000 * PICO_PER_CENT), "USD 50.00");
    }
    #[test]
    fn parse() {
        assert_eq!(parse_usd("0.21"), Some(ADMISSION_MIN));
        assert_eq!(parse_usd("0.000042"), Some(42_000_000));
        assert_eq!(parse_usd("1e3"), None);
        assert_eq!(parse_usd("-1"), None);
        assert_eq!(parse_usd("0.0000000000001"), None);
        assert_eq!(parse_usd("."), None);
    }
}
