//! The data-only model extension of a signed official index. No plugin configuration,
//! cache, driver, login or I/O lives here. The caller verifies the signature **before**
//! passing the original index bytes, then checks Hub compatibility and replay policy.
//! Always merge one snapshot with the original inputs, never with a previous merge.

mod catalog;
mod parse;

pub use catalog::*;
pub use parse::*;

#[cfg(test)]
mod tests;
