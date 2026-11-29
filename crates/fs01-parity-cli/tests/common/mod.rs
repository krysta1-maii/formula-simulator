use fs01_parity_cli::canonical;
use fs01_parity_cli::table::CANONICAL_NAN_BITS;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

static NEXT_DIRECTORY: AtomicUsize = AtomicUsize::new(0);

pub struct TestDirectory {
    path: PathBuf,
}

impl TestDirectory {
    pub fn new() -> Self {
        let sequence = NEXT_DIRECTORY.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "fs01-parity-cli-test-{}-{sequence}",
            std::process::id()
        ));
        fs::create_dir(&path).expect("create test directory");
        Self { path }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[derive(Clone, Copy)]
pub struct TestCell {
    pub bits: u64,
    pub tag: u8,
}

pub fn number(value: f64) -> TestCell {
    TestCell {
        bits: value.to_bits(),
        tag: 0,
    }
}

pub fn null() -> TestCell {
    TestCell {
        bits: CANONICAL_NAN_BITS,
        tag: 1,
    }
}

pub fn nan() -> TestCell {
    TestCell {
        bits: CANONICAL_NAN_BITS,
        tag: 2,
    }
}

pub fn infinity(positive: bool) -> TestCell {
    TestCell {
        bits: if positive {
            f64::INFINITY.to_bits()
        } else {
            f64::NEG_INFINITY.to_bits()
        },
        tag: if positive { 3 } else { 4 },
    }
}

pub struct FixtureTable {
    pub path: String,
    pub name: String,
    pub columns: Vec<Value>,
    pub rows: Vec<Vec<TestCell>>,
}

pub fn f64_column(path: &str, unit: &str) -> Value {
    json!({
        "path": path,
        "unit": unit,
        "kind": "f64",
        "atol": 1e-12,
        "rtol": 1e-12
    })
}

pub fn special_column(path: &str) -> Value {
    json!({
        "path": path,
        "unit": "1",
        "kind": "f64",
        "allowNull": true,
        "allowNonFinite": true,
        "atol": 0,
        "rtol": 0
    })
}

pub fn i32_column(path: &str) -> Value {
    json!({
        "path": path,
        "unit": "1",
        "kind": "i32",
        "atol": 0,
        "rtol": 0
    })
}

pub fn enum_column(path: &str) -> Value {
    json!({
        "path": path,
        "unit": "1",
        "kind": "enum",
        "values": ["HOLD", "SLIP"],
        "atol": 0,
        "rtol": 0
    })
}

pub fn basic_table(values: &[f64]) -> FixtureTable {
    FixtureTable {
        path: "static/sample.fsgv".to_owned(),
        name: "sample".to_owned(),
        columns: vec![
            i32_column("/sample/caseIndex"),
            i32_column("/sample/step"),
            f64_column("/sample/value", "m"),
            enum_column("/sample/mode"),
        ],
        rows: values
            .iter()
            .enumerate()
            .map(|(index, value)| {
                vec![
                    number(index as f64),
                    number(index as f64),
                    number(*value),
                    number((index % 2) as f64),
                ]
            })
            .collect(),
    }
}

pub fn special_table(cells: &[TestCell]) -> FixtureTable {
    FixtureTable {
        path: "unit/encoding.fsgv".to_owned(),
        name: "encoding".to_owned(),
        columns: vec![special_column("/encoding/value")],
        rows: cells.iter().map(|cell| vec![*cell]).collect(),
    }
}

pub fn write_package(root: &Path, tables: &[FixtureTable]) {
    write_package_with_json(root, tables, &[]);
}

pub fn write_package_with_json(root: &Path, tables: &[FixtureTable], documents: &[(&str, Value)]) {
    let mut files = std::collections::BTreeMap::new();
    let mut manifest_tables = Vec::new();
    for table in tables {
        let bytes = encode_table(table);
        manifest_tables.push(json!({
            "path": table.path,
            "table": table.name,
            "rows": table.rows.len(),
            "columns": table.columns.len(),
            "tagCounts": tag_counts(table),
        }));
        files.insert(table.path.clone(), bytes);
    }
    let allowed_tables: Vec<_> = tables
        .iter()
        .filter(|table| {
            table.columns.iter().any(|column| {
                column
                    .get("allowNonFinite")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            })
        })
        .map(|table| &table.path)
        .collect();
    let manifest = json!({
        "format": "fs01-golden",
        "formatVersion": 1,
        "appVersion": "0.8.0",
        "baselineCommit": "fixture",
        "coverage": {"tables": tables.len()},
        "tables": manifest_tables,
        "nonFinitePolicy": {"default": "reject", "allowedTables": allowed_tables},
    });
    let manifest_bytes = format!("{}\n", canonical::stringify(&manifest).expect("canonical"));
    files.insert("manifest.json".to_owned(), manifest_bytes.into_bytes());
    for (path, value) in documents {
        let bytes = format!("{}\n", canonical::stringify(value).expect("canonical JSON"));
        files.insert((*path).to_owned(), bytes.into_bytes());
    }
    for (path, bytes) in &files {
        let destination = root.join(path);
        fs::create_dir_all(destination.parent().expect("parent")).expect("create parent");
        fs::write(destination, bytes).expect("write fixture");
    }
    write_checksums(root, &files.keys().cloned().collect::<Vec<_>>());
}

pub fn write_json(root: &Path, path: &str, value: &Value) {
    let destination = root.join(path);
    fs::create_dir_all(destination.parent().expect("parent")).expect("create JSON parent");
    fs::write(
        destination,
        format!("{}\n", canonical::stringify(value).expect("canonical JSON")),
    )
    .expect("write JSON");
    let sums = fs::read_to_string(root.join("SHA256SUMS")).expect("checksums");
    let mut paths: Vec<String> = sums.lines().map(|line| line[66..].to_owned()).collect();
    if !paths.iter().any(|entry| entry == path) {
        paths.push(path.to_owned());
    }
    write_checksums(root, &paths);
}

pub fn encode_table(table: &FixtureTable) -> Vec<u8> {
    assert!(table
        .rows
        .iter()
        .all(|row| row.len() == table.columns.len()));
    let has_tags = table.rows.iter().flatten().any(|cell| cell.tag != 0);
    let header = json!({
        "format": "FS01GV01",
        "table": table.name,
        "rowOrder": "row-major",
        "endianness": "little",
        "columns": table.columns,
    });
    let header = canonical::stringify(&header).expect("canonical header");
    let cells = table.rows.len() * table.columns.len();
    let mut output = vec![0; 32 + header.len()];
    output[..8].copy_from_slice(b"FS01GV01");
    output[8..10].copy_from_slice(&1_u16.to_le_bytes());
    output[10..12].copy_from_slice(&u16::from(has_tags).to_le_bytes());
    output[12..16].copy_from_slice(&(header.len() as u32).to_le_bytes());
    output[16..24].copy_from_slice(&(table.rows.len() as u64).to_le_bytes());
    output[24..28].copy_from_slice(&(table.columns.len() as u32).to_le_bytes());
    let tag_bytes = if has_tags { cells } else { 0 };
    output[28..32].copy_from_slice(&(tag_bytes as u32).to_le_bytes());
    output[32..32 + header.len()].copy_from_slice(header.as_bytes());
    while output.len() % 8 != 0 {
        output.push(0);
    }
    for row in &table.rows {
        for cell in row {
            output.extend_from_slice(&cell.bits.to_le_bytes());
        }
    }
    if has_tags {
        for row in &table.rows {
            for cell in row {
                output.push(cell.tag);
            }
        }
    }
    output
}

pub fn resign(root: &Path) {
    let sums = fs::read_to_string(root.join("SHA256SUMS")).expect("checksums");
    let paths: Vec<String> = sums.lines().map(|line| line[66..].to_owned()).collect();
    write_checksums(root, &paths);
}

fn write_checksums(root: &Path, paths: &[String]) {
    let mut paths = paths.to_vec();
    paths.sort();
    let mut sums = String::new();
    for path in paths {
        let bytes = fs::read(root.join(&path)).expect("read checksum input");
        sums.push_str(&hex::encode(Sha256::digest(bytes)));
        sums.push_str("  ");
        sums.push_str(&path);
        sums.push('\n');
    }
    fs::write(root.join("SHA256SUMS"), sums).expect("write checksums");
}

fn tag_counts(table: &FixtureTable) -> Value {
    let mut null_count = 0;
    let mut nan = 0;
    let mut positive_infinity = 0;
    let mut negative_infinity = 0;
    for cell in table.rows.iter().flatten() {
        match cell.tag {
            1 => null_count += 1,
            2 => nan += 1,
            3 => positive_infinity += 1,
            4 => negative_infinity += 1,
            _ => {}
        }
    }
    json!({
        "null": null_count,
        "nan": nan,
        "positiveInfinity": positive_infinity,
        "negativeInfinity": negative_infinity,
    })
}
