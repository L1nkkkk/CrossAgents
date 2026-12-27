//! Several CLIs return the login and model picker in one status probe.
//! Keep both on the same per-login generation, including when quota and
//! model requests race. Invalidating a slot detaches any outstanding read.
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use crossagents_core::{Account, AccountModels, AccountStatus, ModelInfo};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

type Slots<T> = HashMap<(String, PathBuf), Arc<AsyncMutex<Slot<T>>>>;

pub(crate) struct ProbeCache<T = ()>(Mutex<Slots<T>>);

impl<T> Default for ProbeCache<T> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<T> ProbeCache<T> {
    pub async fn slot(&self, account: &Account) -> OwnedMutexGuard<Slot<T>> {
        let key = (account.id.clone(), account.home.clone());
        let slot = self.0.lock().unwrap().entry(key).or_default().clone();
        slot.lock_owned().await
    }

    pub fn forget(&self, account: &Account) {
        self.0
            .lock()
            .unwrap()
            .remove(&(account.id.clone(), account.home.clone()));
    }
}

pub(crate) struct Slot<T> {
    last: Option<(Instant, Probe)>,
    /// Provider-specific login data, discarded with this generation.
    pub extra: Option<T>,
}

impl<T> Default for Slot<T> {
    fn default() -> Self {
        Self {
            last: None,
            extra: None,
        }
    }
}

impl<T> Slot<T> {
    pub fn recent(&self, ttl: Duration) -> Option<Probe> {
        self.last
            .as_ref()
            .filter(|(at, _)| at.elapsed() < ttl)
            .map(|(_, p)| p.clone())
    }

    pub fn previous(&self) -> Option<&Probe> {
        self.last.as_ref().map(|(_, p)| p)
    }

    pub fn store(
        &mut self,
        started: DateTime<Utc>,
        (status, models): (AccountStatus, Vec<ModelInfo>),
    ) -> Probe {
        let probe = Probe {
            started,
            status,
            models,
        };
        self.last = Some((Instant::now(), probe.clone()));
        probe
    }
}

#[derive(Clone)]
pub(crate) struct Probe {
    started: DateTime<Utc>,
    pub status: AccountStatus,
    pub models: Vec<ModelInfo>,
}

impl Probe {
    pub fn discovery(self) -> AccountModels {
        let logged_in = (!self.status.login_unknown).then_some(self.status.logged_in);
        // Some initialize replies include public presets even when signed out.
        // An inconclusive probe is never a new grant or a revocation.
        let models = if logged_in == Some(true) {
            self.models
        } else {
            Vec::new()
        };
        let known = !models.is_empty();
        AccountModels {
            logged_in,
            ..AccountModels::new(models, known).probed_at(self.started)
        }
    }
}
