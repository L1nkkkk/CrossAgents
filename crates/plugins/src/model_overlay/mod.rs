//! The data-only model extension of a signed official index. No plugin configuration,
//! cache, driver, login or I/O lives here. The caller verifies the signature **before**
//! passing the original index bytes, then checks Hub compatibility and replay policy.
//! Always merge one snapshot with the original inputs, never with a previous merge.

use std::sync::Arc;

/// Immutable data for one publication. Keep this Arc for the entire operation,
/// including any async discovery. A rollback to built-in still has a generation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelSnapshot {
    pub revision: String,
    pub data: Option<Arc<VerifiedData>>,
    pub local: LocalModels,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LocalModels {
    pub config: Vec<String>,
    pub directory: Vec<String>,
    pub config_efforts: Vec<String>,
    pub directory_efforts: Vec<String>,
    pub vendor_efforts: Vec<String>,
}

mod catalog;
mod parse;

pub use catalog::*;
pub use parse::*;

#[cfg(test)]
mod tests;
