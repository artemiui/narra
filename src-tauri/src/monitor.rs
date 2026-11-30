//! Narra's own memory and CPU use, summed over its whole process tree: the Rust core plus
//! the webview's helper processes (WebView2 or WebKitGTK), which hold most of the memory.

use serde::Serialize;
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    /// Bytes resident across all of Narra's processes.
    pub memory: u64,
    /// Bytes resident in the Rust core alone.
    pub core_memory: u64,
    /// Percent of total CPU capacity, as Task Manager reports it.
    pub cpu: f32,
    pub processes: usize,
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
            system: System::new().ok(),
            tree: Vec::new(),
            scanned: None,
            cpus: std::thread::available_parallelism().map_or(1, |n| n.get()) as f32,
        }
    }

    /// Takes a sample. CPU use is measured since the previous sample, so the first reads 0.
    pub fn sample(&mut self) -> Option<Usage> {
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
        let processes: Vec<_> = self
            .tree
            .iter()
            .filter_map(|p| system.process(*p))
            .collect();
        Some(Usage {
            memory: processes.iter().map(|p| p.memory()).sum(),
            core_memory: system.process(me).map_or(0, |p| p.memory()),
            cpu: processes.iter().map(|p| p.cpu_usage()).sum::<f32>() / self.cpus,
            processes: processes.len(),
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
        assert!(first.processes >= 1);
        assert!(
            first.core_memory > 1 << 20,
            "a running test uses more than 1 MB"
        );
        std::thread::sleep(Duration::from_millis(50));
        let second = m.sample().unwrap();
        assert!(second.cpu >= 0.0 && second.cpu <= 100.0);
    }
}
