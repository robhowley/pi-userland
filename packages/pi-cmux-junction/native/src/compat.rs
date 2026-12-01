//! The legacy protocol uses JavaScript number formatting and English collation.
use icu_collator::{options::CollatorOptions, Collator};
use icu_locale::locale;
use std::cmp::Ordering;

pub fn locale_compare(left: &str, right: &str) -> Ordering {
    // Compiled ICU data avoids an OS locale/package dependency.
    Collator::try_new(locale!("en").into(), CollatorOptions::default())
        .expect("compiled English collation data")
        .compare(left, right)
}
