//! Narra's own memory and CPU use, measured as Task Manager does (private working set),
//! with the web view's helper processes (WebView2 or WebKitGTK) reported separately.

use serde::Serialize;
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    /// Narra's own process: private working set in bytes, as Task Manager's Memory column.
    pub memory: u64,
    /// Narra's own process: percent of total CPU capacity, as Task Manager reports it.
    pub cpu: f32,
    /// The web view's helper processes (WebView2 or WebKitGTK), measured the same way.
    pub webview_memory: u64,
    pub webview_cpu: f32,
    pub helpers: usize,
}

/// Memory that belongs to one process alone. Summing total working sets counts shared
/// system libraries once per process and overstates use several times over.
#[cfg(windows)]
fn private_bytes(pid: u32) -> Option<u64> {
    use windows_sys::Win32::{
        Foundation::CloseHandle,
        System::{
            ProcessStatus::{
                K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX2,
            },
            Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
        },
    };
    // SAFETY: the handle is checked before use and always closed; the struct is plain data
    // whose size is passed to the call.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut counters: PROCESS_MEMORY_COUNTERS_EX2 = std::mem::zeroed();
        counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
        let ok = K32GetProcessMemoryInfo(
            handle,
            &mut counters as *mut _ as *mut PROCESS_MEMORY_COUNTERS,
            counters.cb,
        );
        CloseHandle(handle);
        (ok != 0).then_some(counters.PrivateWorkingSetSize as u64)
    }
}
#[cfg(not(windows))]
fn private_bytes(_pid: u32) -> Option<u64> {
    None
}

pub struct Monitor {
    system: Option<System>,
    tree: Vec<Pid>,
    scanned: Option<Instant>,
    cpus: f32,
}

impl Monitor {
    pub fn new() -> Self {
        Self {
            // Defer sysinfo allocation until the in-app monitor is actually polled.
            system: None,
            tree: Vec::new(),
            scanned: None,
            cpus: std::thread::available_parallelism().map_or(1, |n| n.get()) as f32,
        }
    }

    /// Takes a sample. CPU use is measured since the previous sample, so the first reads 0.
    pub fn sample(&mut self) -> Option<Usage> {
        if self.system.is_none() {
            self.system = System::new().ok();
        }
        let system = self.system.as_mut()?;
        let me = Pid::from_u32(std::process::id());
        let kind = ProcessRefreshKind::nothing().with_memory().with_cpu();
        // Rediscover helper processes every 10 s; in between refresh only ours, which is cheap.
        if self
            .scanned
            .is_none_or(|t| t.elapsed() > Duration::from_secs(10))
        {
            system.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
            let mut tree = HashSet::from([me]);
            loop {
                let before = tree.len();
                for (pid, process) in system.processes() {
                    if process.parent().is_some_and(|p| tree.contains(&p)) {
                        tree.insert(*pid);
                    }
                }
                if tree.len() == before {
                    break;
                }
            }
            self.tree = tree.into_iter().collect();
            self.scanned = Some(Instant::now());
        } else {
            system.refresh_processes_specifics(ProcessesToUpdate::Some(&self.tree), true, kind);
        }
        let measure = |pid: &Pid| {
            let process = system.process(*pid)?;
            let memory = private_bytes(pid.as_u32()).unwrap_or_else(|| process.memory());
            Some((memory, process.cpu_usage()))
        };
        let (memory, cpu) = measure(&me).unwrap_or_default();
        let helpers: Vec<_> = self
            .tree
            .iter()
            .filter(|p| **p != me)
            .filter_map(measure)
            .collect();
        Some(Usage {
            memory,
            cpu: cpu / self.cpus,
            webview_memory: helpers.iter().map(|h| h.0).sum(),
            webview_cpu: helpers.iter().map(|h| h.1).sum::<f32>() / self.cpus,
            helpers: helpers.len(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_this_process() {
        let mut m = Monitor::new();
        let first = m.sample().unwrap();
        assert!(
            first.memory > 256 << 10,
            "a running test uses some private memory"
        );
        assert!(first.memory < 1 << 30);
        std::thread::sleep(Duration::from_millis(50));
        let second = m.sample().unwrap();
        assert!(second.cpu >= 0.0 && second.cpu <= 100.0);
    }
}
