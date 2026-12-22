use std::path::{Path, PathBuf};
use std::process::Command;

fn backend_marker(root: &Path) -> PathBuf {
    root.join("backend")
        .join("astock_backtester")
        .join("__init__.py")
}

fn compile_time_project_root() -> Option<PathBuf> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let root = manifest_dir.parent()?.to_path_buf();
    if backend_marker(&root).exists() {
        Some(root)
    } else {
        None
    }
}

pub fn resolve_project_root_from(start: &Path) -> Option<PathBuf> {
    for candidate in start.ancestors() {
        if backend_marker(candidate).exists() {
            return Some(candidate.to_path_buf());
        }
    }
    None
}

pub fn project_root() -> Result<PathBuf, String> {
    if let Ok(value) = std::env::var("ASTOCK_BACKTESTER_PROJECT_ROOT") {
        let path = PathBuf::from(value);
        if backend_marker(&path).exists() {
            return Ok(path);
        }
    }

    if let Ok(current_dir) = std::env::current_dir() {
        if let Some(path) = resolve_project_root_from(&current_dir) {
            return Ok(path);
        }
    }

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            if let Some(path) = resolve_project_root_from(exe_dir) {
                return Ok(path);
            }
        }
    }

    if let Some(path) = compile_time_project_root() {
        return Ok(path);
    }

    Err("project root was not found; expected backend/astock_backtester under the workspace root".to_string())
}

pub fn backend_dir(root: &Path) -> PathBuf {
    root.join("backend")
}

pub fn bundled_python_path(root: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        root.join(".venv/bin/python")
    } else {
        root.join(".tools").join("python-3.11.9").join("python.exe")
    }
}

pub fn runtime_data_dir_from_root(root: &Path) -> PathBuf {
    root.join("运行产物").join("本地数据仓")
}

// Rust 的服务锁、Python 服务与回测 CLI 必须指向同一目录。新仓库没有缓存别名，
// AI 配置又写在缓存的父目录，所以不能直接在仓库根创建 .astock-cache。
pub fn debug_cache_dir(root: &Path, cache_dir: &str) -> PathBuf {
    if cache_dir.is_empty() {
        return PathBuf::new(); // CLI 以空路径表示不使用本地缓存。
    }
    let path = root.join(cache_dir);
    if cache_dir == ".astock-cache"
        && path.symlink_metadata().is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    {
        return runtime_data_dir_from_root(root);
    }
    path
}

pub fn python_command() -> Result<Command, String> {
    if let Ok(path) = std::env::var("ASTOCK_BACKTESTER_PYTHON") {
        return Ok(Command::new(path));
    }

    if let Ok(root) = project_root() {
        let bundled = bundled_python_path(&root);
        if bundled.exists() {
            return Ok(Command::new(bundled));
        }
    }

    if Command::new("python").arg("--version").output().is_ok() {
        return Ok(Command::new("python"));
    }
    if Command::new("py").args(["-3", "--version"]).output().is_ok() {
        let mut command = Command::new("py");
        command.arg("-3");
        return Ok(command);
    }
    Err("python runtime was not found; set ASTOCK_BACKTESTER_PYTHON".to_string())
}

#[cfg(test)]
mod tests {
    use super::{backend_dir, bundled_python_path, compile_time_project_root, resolve_project_root_from};
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(name: &str) -> std::path::PathBuf {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be valid")
            .as_nanos();
        std::env::temp_dir().join(format!("astock-backtester-{name}-{suffix}"))
    }

    #[test]
    fn resolves_project_root_from_nested_runtime_directory() {
        let root = unique_temp_dir("project-root");
        let runtime_dir = root.join("运行产物").join("桌面软件");
        let backend_dir_path = root.join("backend").join("astock_backtester");
        fs::create_dir_all(&runtime_dir).expect("runtime dir should exist");
        fs::create_dir_all(&backend_dir_path).expect("backend dir should exist");
        fs::write(backend_dir_path.join("__init__.py"), "").expect("marker file should exist");

        let resolved = resolve_project_root_from(&runtime_dir).expect("project root should resolve");
        assert_eq!(resolved, root);

        fs::remove_dir_all(&root).expect("temp tree should be removed");
    }

    #[test]
    fn backend_dir_and_bundled_python_stay_under_project_root() {
        let root = unique_temp_dir("bundled-python");

        assert_eq!(backend_dir(&root), root.join("backend"));
        let expected = if cfg!(target_os = "macos") {
            root.join(".venv/bin/python")
        } else {
            root.join(".tools").join("python-3.11.9").join("python.exe")
        };
        assert_eq!(bundled_python_path(&root), expected);
    }

    #[test]
    fn debug_cache_keeps_existing_paths_and_isolates_a_fresh_checkout() {
        let root = unique_temp_dir("debug cache");
        let alias = root.join(".astock-cache");
        let warehouse = root.join("运行产物").join("本地数据仓");
        fs::create_dir_all(&root).unwrap();
        let fresh = super::debug_cache_dir(&root, ".astock-cache");
        let custom = super::debug_cache_dir(&root, "custom");
        let absolute = super::debug_cache_dir(&root, warehouse.to_str().unwrap());
        fs::create_dir(&alias).unwrap();
        let existing = super::debug_cache_dir(&root, ".astock-cache");
        fs::remove_dir_all(&root).unwrap();

        assert_eq!(fresh, warehouse);
        assert_eq!(custom, root.join("custom"));
        assert_eq!(absolute, warehouse);
        assert_eq!(existing, alias);
        assert!(super::debug_cache_dir(&root, "").as_os_str().is_empty());
    }

    #[test]
    fn compile_time_project_root_points_to_workspace_root() {
        let root = compile_time_project_root().expect("compile-time workspace root should resolve");

        assert!(backend_dir(&root).join("astock_backtester").join("__init__.py").exists());
    }
}
