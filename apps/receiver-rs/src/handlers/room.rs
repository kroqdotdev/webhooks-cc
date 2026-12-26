//! A room of memory that accounts share. Each may take twice what stays free:
//! alone two thirds of it, and with others there each still finds some.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

pub(super) struct Room {
    size: usize,
    taken: Mutex<Taken>,
}

#[derive(Default)]
pub(super) struct Taken {
    pub(super) total: usize,
    by_account: HashMap<String, usize>,
}

/// Once places of this much together were given back, so is their memory, to
/// the system. glibc keeps that of small buffers otherwise, while large ones,
/// which have memory of their own, fill the rooms again. Only what is given
/// back while a room is this full counts: glibc never keeps more than was
/// taken at once.
const FREED: usize = 64 * 1024 * 1024;
const FULL: usize = 32 * 1024 * 1024;

fn freed(bytes: usize, taken: usize) {
    static SINCE: AtomicUsize = AtomicUsize::new(0);
    static DUE: AtomicBool = AtomicBool::new(false);
    if taken < FULL || SINCE.fetch_add(bytes, Relaxed) + bytes < FREED || DUE.swap(true, Relaxed) {
        return;
    }
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return DUE.store(false, Relaxed);
    };
    runtime.spawn(async {
        // More than once: large buffers fill the rooms within half a second,
        // and connections free theirs after their places.
        for _ in 0..5 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            SINCE.store(0, Relaxed);
            #[cfg(all(target_os = "linux", target_env = "gnu"))]
            // SAFETY: it may be called at any time, from any thread.
            let _ = tokio::task::spawn_blocking(|| unsafe { libc::malloc_trim(0) }).await;
        }
        DUE.store(false, Relaxed);
    });
}

/// A place in a room, given back when it is dropped.
pub struct Place {
    room: Arc<Room>,
    account: String,
    bytes: usize,
}

impl Room {
    pub(super) fn new(size: usize) -> Arc<Self> {
        Arc::new(Self {
            size,
            taken: Mutex::default(),
        })
    }

    pub(super) fn taken(&self) -> MutexGuard<'_, Taken> {
        self.taken.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn is_half_full(&self) -> bool {
        self.taken().total > self.size / 2
    }

    pub(super) fn place(self: &Arc<Self>, account: &str, bytes: usize) -> Option<Place> {
        let mut place = Place {
            room: self.clone(),
            account: account.to_owned(),
            bytes: 0,
        };
        place.grow(bytes).then_some(place)
    }
}

impl Place {
    /// Takes `more` as well, unless there is no room for it.
    pub(super) fn grow(&mut self, more: usize) -> bool {
        let mut taken = self.room.taken();
        let free = self.room.size - taken.total;
        let own = taken.by_account.get(&self.account).copied().unwrap_or(0);
        if more > free || own + more > 2 * free {
            return false;
        }
        taken.total += more;
        match taken.by_account.get_mut(&self.account) {
            Some(own) => *own += more,
            None => {
                taken.by_account.insert(self.account.clone(), more);
            }
        }
        self.bytes += more;
        true
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let mut taken = self.room.taken();
        freed(self.bytes, taken.total);
        taken.total -= self.bytes;
        if let Some(own) = taken.by_account.get_mut(&self.account) {
            *own -= self.bytes;
            if *own == 0 {
                taken.by_account.remove(&self.account);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: usize = 1024 * 1024;

    #[test]
    fn an_account_leaves_room_for_others() {
        let room = Room::new(64 * MIB);
        let of = |account: &str| -> Vec<Place> {
            std::iter::from_fn(|| room.place(account, MIB)).collect()
        };
        let mut first = of("user:a");
        assert_eq!(first.len(), 43);
        assert_eq!(of("user:b").len(), 14);
        first.pop();
        assert!(room.place("user:a", MIB).is_some());
        drop(first);
        assert_eq!(room.taken().total, 0);
        assert!(room.taken().by_account.is_empty());
    }

    #[test]
    fn many_accounts_together_stay_within_the_room() {
        let room = Room::new(11);
        let places: Vec<_> = (0..20)
            .map(|account| room.place(&account.to_string(), 3))
            .collect();
        assert_eq!(places.iter().flatten().count(), 3);
        assert_eq!(room.taken().total, 9);
    }
}
