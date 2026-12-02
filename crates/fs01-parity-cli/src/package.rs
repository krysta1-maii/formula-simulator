//! Whole-package discovery, SHA-256 verification, and manifest validation.

use crate::{canonical, table, table::Table};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestTable {
    pub path: String,
    pub table: String,
    pub rows: u64,
    pub columns: u32,
    #[serde(default)]
    pub tag_counts: Option<table::TagCounts>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NonFinitePolicy {
    pub default: String,
    pub allowed_tables: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub format: String,
    pub format_version: u32,
    pub app_version: Option<String>,
    pub baseline_commit: Option<String>,
    pub coverage: Value,
    pub tables: Vec<ManifestTable>,
    #[serde(default)]
    pub non_finite_policy: Option<NonFinitePolicy>,
}

#[derive(Debug)]
pub struct GoldenPackage {
    pub root: PathBuf,
    pub manifest: Manifest,
    pub tables: BTreeMap<String, Table>,
    pub json_documents: BTreeMap<String, Value>,
    pub file_sha256: BTreeMap<String, String>,
    pub files: usize,
    pub bytes: u64,
    pub package_sha256: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuiteCoverage {
    pub suite: String,
    pub tables: usize,
    pub rows: usize,
    pub columns: usize,
    pub values: usize,
    pub tags: table::TagCounts,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectReport {
    pub command: &'static str,
    pub status: &'static str,
    pub format: String,
    pub format_version: u32,
    pub app_version: Option<String>,
    pub baseline_commit: Option<String>,
    pub files: usize,
    pub bytes: u64,
    pub package_sha256: String,
    pub tables: usize,
    pub json_files: usize,
    pub non_finite_policy: Option<NonFinitePolicy>,
    pub rows: usize,
    pub columns: usize,
    pub values: usize,
    pub tags: table::TagCounts,
    pub suites: Vec<SuiteCoverage>,
    pub manifest_coverage: Value,
}

impl GoldenPackage {
    /// Loads a package by its manifest and checksum file. No table names are
    /// built into the reader; newly exported tables are discovered here.
    pub fn load(root: impl AsRef<Path>) -> Result<Self, String> {
        let root = root.as_ref();
        let metadata =
            fs::symlink_metadata(root).map_err(|error| format!("{}: {error}", root.display()))?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(format!(
                "{}: golden root must be a real directory",
                root.display()
            ));
        }
        let mut actual_files = Vec::new();
        walk_files(root, root, &mut actual_files)?;
        actual_files.sort();

        let sums_path = root.join("SHA256SUMS");
        let sums_bytes =
            fs::read(&sums_path).map_err(|error| format!("{}: {error}", sums_path.display()))?;
        let package_sha256 = hex::encode(Sha256::digest(&sums_bytes));
        let entries = parse_sums(&sums_bytes)?;
        let listed_files: Vec<_> = entries.keys().cloned().collect();
        let mut expected_files: Vec<_> = listed_files
            .iter()
            .cloned()
            .chain(std::iter::once("SHA256SUMS".to_owned()))
            .collect();
        expected_files.sort();
        if actual_files != expected_files {
            return Err(format!(
                "golden file-set mismatch: files on disk {:?}, checksums plus SHA256SUMS {:?}",
                actual_files, expected_files
            ));
        }

        let mut bytes_total = sums_bytes.len() as u64;
        let mut manifest = None;
        let mut tables = BTreeMap::new();
        let mut json_documents = BTreeMap::new();
        for (path, expected_hash) in &entries {
            let data = fs::read(root.join(path)).map_err(|error| format!("{path}: {error}"))?;
            bytes_total = bytes_total
                .checked_add(data.len() as u64)
                .ok_or_else(|| "package byte count overflow".to_owned())?;
            let actual_hash = hex::encode(Sha256::digest(&data));
            if &actual_hash != expected_hash {
                return Err(format!(
                    "{path}: SHA-256 mismatch: expected {expected_hash}, got {actual_hash}"
                ));
            }
            if path.ends_with(".json") {
                let value =
                    canonical::parse_document(&data).map_err(|error| format!("{path}: {error}"))?;
                if path == "manifest.json" {
                    let parsed: Manifest = serde_json::from_value(value.clone())
                        .map_err(|error| format!("manifest.json: invalid manifest: {error}"))?;
                    manifest = Some(parsed);
                }
                json_documents.insert(path.clone(), value);
            } else if path.ends_with(".fsgv") {
                let table = table::decode(path, &data)?;
                tables.insert(path.clone(), table);
            }
        }
        let manifest =
            manifest.ok_or_else(|| "manifest.json is missing from SHA256SUMS".to_owned())?;
        validate_manifest(&manifest, &tables)?;
        Ok(Self {
            root: root.to_path_buf(),
            manifest,
            files: actual_files.len(),
            bytes: bytes_total,
            package_sha256,
            tables,
            json_documents,
            file_sha256: entries,
        })
    }

    pub fn inspect(&self) -> InspectReport {
        let mut suites: BTreeMap<String, SuiteCoverage> = BTreeMap::new();
        let mut totals = table::TagCounts::default();
        let mut rows = 0;
        let mut columns = 0;
        let mut values = 0;
        for table in self.tables.values() {
            let suite = suite_of(&table.package_path).to_owned();
            let entry = suites
                .entry(suite.clone())
                .or_insert_with(|| SuiteCoverage {
                    suite,
                    tables: 0,
                    rows: 0,
                    columns: 0,
                    values: 0,
                    tags: table::TagCounts::default(),
                });
            entry.tables += 1;
            entry.rows += table.rows;
            entry.columns += table.columns.len();
            entry.values += table.rows * table.columns.len();
            add_tags(&mut entry.tags, table.tag_counts);
            add_tags(&mut totals, table.tag_counts);
            rows += table.rows;
            columns += table.columns.len();
            values += table.rows * table.columns.len();
        }
        InspectReport {
            command: "inspect",
            status: "pass",
            format: self.manifest.format.clone(),
            format_version: self.manifest.format_version,
            app_version: self.manifest.app_version.clone(),
            baseline_commit: self.manifest.baseline_commit.clone(),
            files: self.files,
            bytes: self.bytes,
            package_sha256: self.package_sha256.clone(),
            tables: self.tables.len(),
            json_files: self.json_documents.len(),
            non_finite_policy: self.manifest.non_finite_policy.clone(),
            rows,
            columns,
            values,
            tags: totals,
            suites: suites.into_values().collect(),
            manifest_coverage: self.manifest.coverage.clone(),
        }
    }
}

pub fn suite_of(path: &str) -> &str {
    path.split_once('/').map_or(path, |(suite, _)| suite)
}

fn add_tags(target: &mut table::TagCounts, source: table::TagCounts) {
    target.null += source.null;
    target.nan += source.nan;
    target.positive_infinity += source.positive_infinity;
    target.negative_infinity += source.negative_infinity;
    target.negative_zero += source.negative_zero;
}

fn validate_manifest(manifest: &Manifest, tables: &BTreeMap<String, Table>) -> Result<(), String> {
    if manifest.format != "fs01-golden" || manifest.format_version != 1 {
        return Err(format!(
            "manifest.json: unsupported format {} version {}",
            manifest.format, manifest.format_version
        ));
    }
    if let Some(policy) = &manifest.non_finite_policy {
        if policy.default != "reject" {
            return Err(format!(
                "manifest.json: unsupported nonFinitePolicy.default {:?}",
                policy.default
            ));
        }
        let mut unique = BTreeSet::new();
        for path in &policy.allowed_tables {
            validate_package_path(path)?;
            if !path.ends_with(".fsgv") || !unique.insert(path) {
                return Err(format!(
                    "manifest.json: invalid or duplicate non-finite whitelist entry {path}"
                ));
            }
        }
    }
    let empty_whitelist = Vec::new();
    let allowed_non_finite = manifest
        .non_finite_policy
        .as_ref()
        .map_or(&empty_whitelist, |policy| &policy.allowed_tables);
    let mut manifest_paths = BTreeSet::new();
    for entry in &manifest.tables {
        validate_package_path(&entry.path)?;
        if !entry.path.ends_with(".fsgv") || !manifest_paths.insert(&entry.path) {
            return Err(format!(
                "manifest.json: invalid or duplicate table {}",
                entry.path
            ));
        }
        let table = tables
            .get(&entry.path)
            .ok_or_else(|| format!("manifest.json: missing table {}", entry.path))?;
        if table.name != entry.table
            || table.rows as u64 != entry.rows
            || table.columns.len() != entry.columns as usize
        {
            return Err(format!(
                "manifest.json: table identity/row/column mismatch at {}",
                entry.path
            ));
        }
        if !allowed_non_finite.contains(&entry.path)
            && table.columns.iter().any(|column| column.allow_non_finite)
        {
            return Err(format!(
                "manifest.json: table {} uses allowNonFinite without nonFinitePolicy whitelist permission",
                entry.path
            ));
        }
        if let Some(expected) = entry.tag_counts {
            let actual = table.tag_counts;
            if expected.null != actual.null
                || expected.nan != actual.nan
                || expected.positive_infinity != actual.positive_infinity
                || expected.negative_infinity != actual.negative_infinity
            {
                return Err(format!(
                    "manifest.json: tag-count mismatch at {}",
                    entry.path
                ));
            }
        }
    }
    let actual_paths: BTreeSet<_> = tables.keys().collect();
    if manifest_paths != actual_paths {
        return Err("manifest.json: table set differs from packaged .fsgv files".to_owned());
    }
    if let Some(unused) = allowed_non_finite
        .iter()
        .find(|path| !manifest_paths.contains(*path))
    {
        return Err(format!(
            "manifest.json: non-finite whitelist names unknown table {unused}"
        ));
    }
    Ok(())
}

fn parse_sums(bytes: &[u8]) -> Result<BTreeMap<String, String>, String> {
    let text =
        std::str::from_utf8(bytes).map_err(|error| format!("SHA256SUMS is not UTF-8: {error}"))?;
    let body = text
        .strip_suffix('\n')
        .ok_or_else(|| "SHA256SUMS must end with LF".to_owned())?;
    if body.is_empty() || body.contains('\r') {
        return Err("SHA256SUMS is empty or contains CR".to_owned());
    }
    let mut entries = BTreeMap::new();
    let mut previous = None;
    for line in body.split('\n') {
        let bytes = line.as_bytes();
        if bytes.len() < 67
            || !bytes[..64]
                .iter()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
            || bytes.get(64..66) != Some(b"  ")
        {
            return Err(format!("SHA256SUMS: invalid line {line:?}"));
        }
        let hash = &line[..64];
        let path = &line[66..];
        validate_package_path(path)?;
        if path == "SHA256SUMS" || previous.is_some_and(|previous| previous >= path) {
            return Err("SHA256SUMS: paths must be unique, sorted, and exclude itself".to_owned());
        }
        previous = Some(path);
        if entries.insert(path.to_owned(), hash.to_owned()).is_some() {
            return Err(format!("SHA256SUMS: duplicate path {path}"));
        }
    }
    Ok(entries)
}

fn normalize_relative_package_path(relative: &Path) -> Result<String, String> {
    let mut parts = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(part) => {
                let text = part
                    .to_str()
                    .ok_or_else(|| format!("{}: non-UTF-8 package path", relative.display()))?;
                parts.push(text);
            }
            _ => {
                return Err(format!("unsafe package path: {:?}", relative));
            }
        }
    }
    if parts.is_empty() {
        return Err(format!("unsafe package path: {:?}", relative));
    }
    Ok(parts.join("/"))
}

fn validate_package_path(path: &str) -> Result<(), String> {
    let valid = !path.is_empty()
        && !path.starts_with('/')
        && !path.contains('\\')
        && Path::new(path)
            .components()
            .all(|component| matches!(component, Component::Normal(_)));
    if valid {
        Ok(())
    } else {
        Err(format!("unsafe package path: {path:?}"))
    }
}

fn walk_files(root: &Path, directory: &Path, output: &mut Vec<String>) -> Result<(), String> {
    let mut entries = fs::read_dir(directory)
        .map_err(|error| format!("{}: {error}", directory.display()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("{}: {error}", directory.display()))?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let path = entry.path();
        let relative = path
            .strip_prefix(root)
            .map_err(|error| format!("{}: {error}", path.display()))?;
        let name = normalize_relative_package_path(relative)?;
        validate_package_path(&name)?;
        let metadata =
            fs::symlink_metadata(&path).map_err(|error| format!("{}: {error}", path.display()))?;
        if metadata.file_type().is_symlink() {
            return Err(format!("{name}: symlinks are not allowed"));
        }
        if metadata.is_dir() {
            walk_files(root, &path, output)?;
        } else if metadata.is_file() {
            output.push(name);
        } else {
            return Err(format!("{name}: package entry is not a regular file"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{normalize_relative_package_path, validate_package_path};
    use std::path::{Path, PathBuf};

    #[test]
    fn normalizes_nested_relative_paths_with_forward_slashes() {
        let nested = PathBuf::from("dynamics")
            .join("sub")
            .join("launch.detail.fsgv");
        let normalized = normalize_relative_package_path(&nested).expect("valid relative path");
        assert_eq!(normalized, "dynamics/sub/launch.detail.fsgv");
        validate_package_path(&normalized).expect("normalized path must validate");

        let single = Path::new("manifest.json");
        let single_norm = normalize_relative_package_path(single).expect("valid root file");
        assert_eq!(single_norm, "manifest.json");
        validate_package_path(&single_norm).expect("single path must validate");
    }

    #[test]
    fn rejects_unsafe_relative_and_backslash_package_paths() {
        for unsafe_path in [
            Path::new(""),
            Path::new("."),
            Path::new("./manifest.json"),
            Path::new("../manifest.json"),
            Path::new("dynamics/../manifest.json"),
            Path::new("/abs/manifest.json"),
        ] {
            assert!(
                normalize_relative_package_path(unsafe_path).is_err(),
                "expected {unsafe_path:?} to be rejected"
            );
        }
        assert!(validate_package_path("dynamics\\launch.detail.fsgv").is_err());
        assert!(validate_package_path("/dynamics/launch.detail.fsgv").is_err());
        assert!(validate_package_path("").is_err());
    }
}
