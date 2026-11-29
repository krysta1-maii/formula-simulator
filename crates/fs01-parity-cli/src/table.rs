//! Reader and validator for the FS01GV01 binary table format.

use crate::canonical;
use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};
use std::collections::BTreeSet;

pub const MAGIC: &[u8; 8] = b"FS01GV01";
pub const FORMAT_VERSION: u16 = 1;
pub const CANONICAL_NAN_BITS: u64 = 0x7ff8_0000_0000_0000;
pub const DEFAULT_ABSOLUTE_TOLERANCE: f64 = 1e-12;
pub const DEFAULT_RELATIVE_TOLERANCE: f64 = 1e-12;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ColumnKind {
    F64,
    I32,
    Bool,
    Enum,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Column {
    pub path: String,
    pub unit: String,
    pub kind: ColumnKind,
    #[serde(default)]
    pub values: Option<Vec<String>>,
    #[serde(default)]
    pub allow_null: bool,
    #[serde(default)]
    pub allow_non_finite: bool,
    #[serde(default)]
    pub atol: Option<f64>,
    #[serde(default)]
    pub rtol: Option<f64>,
}

impl Column {
    pub fn absolute_tolerance(&self) -> f64 {
        self.atol.unwrap_or(match self.kind {
            ColumnKind::F64 => DEFAULT_ABSOLUTE_TOLERANCE,
            _ => 0.0,
        })
    }

    pub fn relative_tolerance(&self) -> f64 {
        self.rtol.unwrap_or(match self.kind {
            ColumnKind::F64 => DEFAULT_RELATIVE_TOLERANCE,
            _ => 0.0,
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TableHeader {
    format: String,
    table: String,
    row_order: String,
    endianness: String,
    columns: Vec<Column>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagCounts {
    #[serde(default)]
    pub null: u64,
    #[serde(default)]
    pub nan: u64,
    #[serde(default)]
    pub positive_infinity: u64,
    #[serde(default)]
    pub negative_infinity: u64,
    #[serde(default)]
    pub negative_zero: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueClass {
    Finite,
    NegativeZero,
    Null,
    #[serde(rename = "nan")]
    NaN,
    PositiveInfinity,
    NegativeInfinity,
    Missing,
}

#[derive(Clone, Copy, Debug)]
pub struct Cell {
    pub bits: u64,
    pub tag: u8,
}

impl Cell {
    pub fn class(self) -> ValueClass {
        match self.tag {
            1 => ValueClass::Null,
            2 => ValueClass::NaN,
            3 => ValueClass::PositiveInfinity,
            4 => ValueClass::NegativeInfinity,
            _ if self.bits == 0x8000_0000_0000_0000 => ValueClass::NegativeZero,
            _ => ValueClass::Finite,
        }
    }

    pub fn number(self) -> Option<f64> {
        (self.tag == 0).then(|| f64::from_bits(self.bits))
    }
}

#[derive(Debug)]
pub struct Table {
    pub package_path: String,
    pub name: String,
    pub columns: Vec<Column>,
    pub rows: usize,
    bits: Vec<u64>,
    tags: Option<Vec<u8>>,
    pub tag_counts: TagCounts,
}

impl Table {
    pub fn cell(&self, row: usize, column: usize) -> Cell {
        let index = row * self.columns.len() + column;
        Cell {
            bits: self.bits[index],
            tag: self.tags.as_ref().map_or(0, |tags| tags[index]),
        }
    }

    pub fn json_value(&self, row: usize, column: usize) -> Value {
        let cell = self.cell(row, column);
        let schema = &self.columns[column];
        match cell.class() {
            ValueClass::Null | ValueClass::Missing => Value::Null,
            ValueClass::NaN => special_json("NaN"),
            ValueClass::PositiveInfinity => special_json("+Infinity"),
            ValueClass::NegativeInfinity => special_json("-Infinity"),
            ValueClass::NegativeZero => special_json("-0"),
            ValueClass::Finite => match schema.kind {
                ColumnKind::F64 => {
                    Number::from_f64(f64::from_bits(cell.bits)).map_or(Value::Null, Value::Number)
                }
                ColumnKind::I32 => Value::Number(Number::from(f64::from_bits(cell.bits) as i32)),
                ColumnKind::Bool => Value::Bool(cell.bits != 0),
                ColumnKind::Enum => schema.values.as_ref().map_or_else(
                    || Value::Null,
                    |values| {
                        values
                            .get(f64::from_bits(cell.bits) as usize)
                            .map_or_else(|| Value::Null, |value| Value::String(value.clone()))
                    },
                ),
            },
        }
    }
}

fn special_json(value: &str) -> Value {
    let mut object = serde_json::Map::new();
    object.insert("$f64".to_owned(), Value::String(value.to_owned()));
    Value::Object(object)
}

/// Decodes and fully validates one FS01GV01 table.
pub fn decode(package_path: &str, data: &[u8]) -> Result<Table, String> {
    if data.len() < 32 {
        return Err(format!("{package_path}: FS01GV01 header is truncated"));
    }
    if &data[..8] != MAGIC {
        return Err(format!("{package_path}: bad FS01GV01 magic"));
    }
    let version = u16::from_le_bytes(array::<2>(data, 8)?);
    if version != FORMAT_VERSION {
        return Err(format!(
            "{package_path}: unsupported FS01GV01 version {version}"
        ));
    }
    let flags = u16::from_le_bytes(array::<2>(data, 10)?);
    if flags & !1 != 0 {
        return Err(format!("{package_path}: unknown FS01GV01 flags {flags}"));
    }
    let has_tags = flags & 1 != 0;
    let header_bytes = u32::from_le_bytes(array::<4>(data, 12)?) as usize;
    let rows_u64 = u64::from_le_bytes(array::<8>(data, 16)?);
    let rows = usize::try_from(rows_u64)
        .map_err(|_| format!("{package_path}: row count does not fit this host"))?;
    let column_count = u32::from_le_bytes(array::<4>(data, 24)?) as usize;
    let tag_bytes = u32::from_le_bytes(array::<4>(data, 28)?) as usize;
    if column_count == 0 {
        return Err(format!("{package_path}: table has no columns"));
    }
    let header_end = 32_usize
        .checked_add(header_bytes)
        .ok_or_else(|| format!("{package_path}: header length overflow"))?;
    if header_end > data.len() {
        return Err(format!("{package_path}: JSON schema is truncated"));
    }
    let data_offset = header_end
        .checked_add(7)
        .map(|offset| offset / 8 * 8)
        .ok_or_else(|| format!("{package_path}: data offset overflow"))?;
    if data_offset > data.len() || data[header_end..data_offset].iter().any(|byte| *byte != 0) {
        return Err(format!(
            "{package_path}: nonzero or truncated schema padding"
        ));
    }
    let cells = rows
        .checked_mul(column_count)
        .ok_or_else(|| format!("{package_path}: cell count overflow"))?;
    let value_bytes = cells
        .checked_mul(8)
        .ok_or_else(|| format!("{package_path}: value length overflow"))?;
    let expected_tag_bytes = if has_tags { cells } else { 0 };
    if tag_bytes != expected_tag_bytes {
        return Err(format!(
            "{package_path}: tag byte count {tag_bytes} != {expected_tag_bytes}"
        ));
    }
    let expected_length = data_offset
        .checked_add(value_bytes)
        .and_then(|length| length.checked_add(tag_bytes))
        .ok_or_else(|| format!("{package_path}: table length overflow"))?;
    if data.len() != expected_length {
        return Err(format!(
            "{package_path}: table length {} != {expected_length}",
            data.len()
        ));
    }

    let header_text = std::str::from_utf8(&data[32..header_end])
        .map_err(|error| format!("{package_path}: schema is not UTF-8: {error}"))?;
    let header_value =
        canonical::parse(header_text).map_err(|error| format!("{package_path}: {error}"))?;
    let header: TableHeader = serde_json::from_value(header_value)
        .map_err(|error| format!("{package_path}: invalid table schema: {error}"))?;
    if header.format != "FS01GV01" {
        return Err(format!("{package_path}: schema format mismatch"));
    }
    if header.row_order != "row-major" || header.endianness != "little" {
        return Err(format!("{package_path}: unsupported layout or endianness"));
    }
    if header.columns.len() != column_count {
        return Err(format!(
            "{package_path}: schema columns {} != header {column_count}",
            header.columns.len()
        ));
    }
    validate_columns(package_path, &header.table, &header.columns)?;

    let mut bits = Vec::with_capacity(cells);
    for index in 0..cells {
        let offset = data_offset + index * 8;
        bits.push(u64::from_le_bytes(array::<8>(data, offset)?));
    }
    let tags = has_tags.then(|| data[data_offset + value_bytes..].to_vec());
    let mut tag_counts = TagCounts::default();
    for row in 0..rows {
        for (column_index, column) in header.columns.iter().enumerate() {
            let index = row * column_count + column_index;
            let tag = tags.as_ref().map_or(0, |tags| tags[index]);
            validate_cell(package_path, column, bits[index], tag, &mut tag_counts)?;
        }
    }

    Ok(Table {
        package_path: package_path.to_owned(),
        name: header.table,
        columns: header.columns,
        rows,
        bits,
        tags,
        tag_counts,
    })
}

fn validate_columns(package_path: &str, table: &str, columns: &[Column]) -> Result<(), String> {
    if table.is_empty() {
        return Err(format!("{package_path}: empty table name"));
    }
    let prefix = format!("/{table}/");
    let mut paths = BTreeSet::new();
    for column in columns {
        if !column.path.starts_with(&prefix) || column.path.len() == prefix.len() {
            return Err(format!(
                "{package_path}: column path {} is outside /{table}/",
                column.path
            ));
        }
        if !paths.insert(&column.path) {
            return Err(format!("{package_path}: duplicate column {}", column.path));
        }
        if column.unit.trim().is_empty() {
            return Err(format!("{package_path}: empty unit at {}", column.path));
        }
        for tolerance in [column.atol, column.rtol].into_iter().flatten() {
            if !tolerance.is_finite() || tolerance < 0.0 {
                return Err(format!(
                    "{package_path}: invalid tolerance at {}",
                    column.path
                ));
            }
        }
        match column.kind {
            ColumnKind::Enum => {
                let values = column
                    .values
                    .as_ref()
                    .ok_or_else(|| format!("{package_path}: enum {} has no values", column.path))?;
                if values.is_empty() || values.iter().collect::<BTreeSet<_>>().len() != values.len()
                {
                    return Err(format!("{package_path}: invalid enum at {}", column.path));
                }
            }
            _ if column.values.is_some() => {
                return Err(format!(
                    "{package_path}: non-enum {} has enum values",
                    column.path
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

fn validate_cell(
    package_path: &str,
    column: &Column,
    bits: u64,
    tag: u8,
    counts: &mut TagCounts,
) -> Result<(), String> {
    let value = f64::from_bits(bits);
    match tag {
        0 => {
            if !value.is_finite() {
                return Err(format!(
                    "{package_path}: non-finite value has finite tag at {}",
                    column.path
                ));
            }
            if bits == 0x8000_0000_0000_0000 {
                counts.negative_zero += 1;
            }
        }
        1 => {
            if !column.allow_null || bits != CANONICAL_NAN_BITS {
                return Err(format!("{package_path}: invalid null at {}", column.path));
            }
            counts.null += 1;
            return Ok(());
        }
        2 => {
            if !column.allow_non_finite || bits != CANONICAL_NAN_BITS {
                return Err(format!("{package_path}: invalid NaN at {}", column.path));
            }
            counts.nan += 1;
            return Ok(());
        }
        3 | 4 => {
            let expected = if tag == 3 {
                f64::INFINITY
            } else {
                f64::NEG_INFINITY
            };
            if !column.allow_non_finite || bits != expected.to_bits() {
                return Err(format!(
                    "{package_path}: invalid infinity at {}",
                    column.path
                ));
            }
            if tag == 3 {
                counts.positive_infinity += 1;
            } else {
                counts.negative_infinity += 1;
            }
            return Ok(());
        }
        _ => {
            return Err(format!(
                "{package_path}: unknown tag {tag} at {}",
                column.path
            ));
        }
    }

    let valid = match column.kind {
        ColumnKind::F64 => true,
        ColumnKind::I32 => {
            value.fract() == 0.0 && value >= i32::MIN as f64 && value <= i32::MAX as f64
        }
        ColumnKind::Bool => bits == 0 || bits == 1.0_f64.to_bits(),
        ColumnKind::Enum => {
            value.fract() == 0.0
                && value >= 0.0
                && column
                    .values
                    .as_ref()
                    .is_some_and(|values| value < values.len() as f64)
        }
    };
    if !valid {
        return Err(format!(
            "{package_path}: value {value:?} violates {:?} at {}",
            column.kind, column.path
        ));
    }
    Ok(())
}

fn array<const N: usize>(data: &[u8], offset: usize) -> Result<[u8; N], String> {
    let end = offset
        .checked_add(N)
        .ok_or_else(|| "binary offset overflow".to_owned())?;
    let bytes = data
        .get(offset..end)
        .ok_or_else(|| "binary input is truncated".to_owned())?;
    let mut result = [0; N];
    result.copy_from_slice(bytes);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::{decode, ValueClass, CANONICAL_NAN_BITS, MAGIC};

    fn fixture() -> Vec<u8> {
        let header = br#"{"columns":[{"allowNonFinite":true,"allowNull":true,"atol":1e-12,"kind":"f64","path":"/encoding/value","rtol":1e-12,"unit":"1"}],"endianness":"little","format":"FS01GV01","rowOrder":"row-major","table":"encoding"}"#;
        let mut data = vec![0; 32 + header.len()];
        data[..8].copy_from_slice(MAGIC);
        data[8..10].copy_from_slice(&1_u16.to_le_bytes());
        data[10..12].copy_from_slice(&1_u16.to_le_bytes());
        data[12..16].copy_from_slice(&(header.len() as u32).to_le_bytes());
        data[16..24].copy_from_slice(&5_u64.to_le_bytes());
        data[24..28].copy_from_slice(&1_u32.to_le_bytes());
        data[28..32].copy_from_slice(&5_u32.to_le_bytes());
        data[32..32 + header.len()].copy_from_slice(header);
        while data.len() % 8 != 0 {
            data.push(0);
        }
        for bits in [
            0x8000_0000_0000_0000,
            CANONICAL_NAN_BITS,
            CANONICAL_NAN_BITS,
            f64::INFINITY.to_bits(),
            f64::NEG_INFINITY.to_bits(),
        ] {
            data.extend_from_slice(&bits.to_le_bytes());
        }
        data.extend_from_slice(&[0, 1, 2, 3, 4]);
        data
    }

    #[test]
    fn reads_negative_zero_and_every_special_tag() {
        let table = decode("unit/encoding.fsgv", &fixture()).expect("valid table");
        let classes: Vec<_> = (0..table.rows)
            .map(|row| table.cell(row, 0).class())
            .collect();
        assert_eq!(
            classes,
            [
                ValueClass::NegativeZero,
                ValueClass::Null,
                ValueClass::NaN,
                ValueClass::PositiveInfinity,
                ValueClass::NegativeInfinity
            ]
        );
    }

    #[test]
    fn rejects_wrong_length_and_noncanonical_nan_payload() {
        let mut truncated = fixture();
        truncated.pop();
        assert!(decode("bad.fsgv", &truncated)
            .expect_err("truncated")
            .contains("table length"));

        let mut bad_nan = fixture();
        let offset = bad_nan.len() - 5 - 4 * 8;
        bad_nan[offset..offset + 8].copy_from_slice(&1_u64.to_le_bytes());
        assert!(decode("bad.fsgv", &bad_nan)
            .expect_err("bad NaN")
            .contains("invalid null"));
    }
}
