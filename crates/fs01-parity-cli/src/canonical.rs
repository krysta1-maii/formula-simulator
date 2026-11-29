//! Canonical JSON used by golden packages.
//!
//! Object keys use ECMAScript's UTF-16 lexicographic order and finite numbers
//! use ECMAScript formatting. Non-finite numbers and negative zero are carried
//! by the reserved `{"$f64":"..."}` representation.

use serde_json::Value;
use std::cmp::Ordering;

const SPECIAL_VALUES: [&str; 4] = ["-0", "NaN", "+Infinity", "-Infinity"];

/// Parses and validates one canonical JSON value without a trailing newline.
pub fn parse(text: &str) -> Result<Value, String> {
    let value: Value =
        serde_json::from_str(text).map_err(|error| format!("invalid canonical JSON: {error}"))?;
    validate_special_values(&value)?;
    let encoded = stringify(&value)?;
    if encoded != text {
        let offset = encoded
            .bytes()
            .zip(text.bytes())
            .position(|(left, right)| left != right)
            .unwrap_or_else(|| encoded.len().min(text.len()));
        let start = offset.saturating_sub(48);
        let canonical_end = (offset + 48).min(encoded.len());
        let input_end = (offset + 48).min(text.len());
        return Err(format!(
            "non-canonical JSON at byte {offset}: canonical {:?}, input {:?}",
            String::from_utf8_lossy(&encoded.as_bytes()[start..canonical_end]),
            String::from_utf8_lossy(&text.as_bytes()[start..input_end])
        ));
    }
    Ok(value)
}

/// Parses a canonical JSON file, which has exactly one trailing LF.
pub fn parse_document(bytes: &[u8]) -> Result<Value, String> {
    let text = std::str::from_utf8(bytes)
        .map_err(|error| format!("canonical JSON is not UTF-8: {error}"))?;
    let body = text
        .strip_suffix('\n')
        .ok_or_else(|| "canonical JSON file must end with LF".to_owned())?;
    parse(body)
}

/// Serializes a JSON value using the golden package's canonical form.
pub fn stringify(value: &Value) -> Result<String, String> {
    let mut output = String::new();
    write_value(value, &mut output)?;
    Ok(output)
}

fn write_value(value: &Value, output: &mut String) -> Result<(), String> {
    match value {
        Value::Null => output.push_str("null"),
        Value::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
        Value::Number(value) => {
            let number = value
                .as_f64()
                .ok_or_else(|| "JSON number is not representable as f64".to_owned())?;
            if !number.is_finite() {
                return Err("non-finite JSON number must use a $f64 tag".to_owned());
            }
            let mut buffer = ryu_js::Buffer::new();
            output.push_str(buffer.format(number));
        }
        Value::String(value) => {
            let encoded = serde_json::to_string(value)
                .map_err(|error| format!("cannot encode JSON string: {error}"))?;
            output.push_str(&encoded);
        }
        Value::Array(values) => {
            output.push('[');
            for (index, value) in values.iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                write_value(value, output)?;
            }
            output.push(']');
        }
        Value::Object(values) => {
            let mut entries: Vec<_> = values.iter().collect();
            entries.sort_by(|(left, _), (right, _)| utf16_cmp(left, right));
            output.push('{');
            for (index, (key, value)) in entries.into_iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                let key = serde_json::to_string(key)
                    .map_err(|error| format!("cannot encode JSON key: {error}"))?;
                output.push_str(&key);
                output.push(':');
                write_value(value, output)?;
            }
            output.push('}');
        }
    }
    Ok(())
}

fn utf16_cmp(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

fn validate_special_values(value: &Value) -> Result<(), String> {
    match value {
        Value::Array(values) => {
            for value in values {
                validate_special_values(value)?;
            }
        }
        Value::Object(values) => {
            if let Some(tag) = values.get("$f64") {
                let valid = values.len() == 1
                    && tag
                        .as_str()
                        .is_some_and(|tag| SPECIAL_VALUES.contains(&tag));
                if !valid {
                    return Err("invalid $f64 object; expected one recognized tag".to_owned());
                }
            }
            for value in values.values() {
                validate_special_values(value)?;
            }
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{parse, parse_document, stringify};
    use serde_json::json;

    #[test]
    fn ecmascript_number_thresholds_are_canonical() {
        assert_eq!(
            stringify(&json!({"x": 1e-7})).expect("number"),
            "{\"x\":1e-7}"
        );
        assert_eq!(
            stringify(&json!({"x": 1e-6})).expect("number"),
            "{\"x\":0.000001}"
        );
        assert_eq!(
            stringify(&json!({"x": 1e20})).expect("number"),
            "{\"x\":100000000000000000000}"
        );
        assert_eq!(
            stringify(&json!({"x": 1e21})).expect("number"),
            "{\"x\":1e+21}"
        );
        let roundtrip = "{\"x\":1.7360000000000013}";
        assert_eq!(
            stringify(&parse(roundtrip).expect("roundtrip")).expect("number"),
            roundtrip
        );
    }

    #[test]
    fn rejects_noncanonical_order_whitespace_and_bad_tags() {
        assert!(parse("{\"b\":1,\"a\":2}").is_err());
        assert!(parse("{\"a\": 1}").is_err());
        assert!(parse("{\"$f64\":\"nan\"}").is_err());
        assert!(parse("{\"$f64\":\"NaN\",\"x\":1}").is_err());
        assert!(parse_document(b"{\"a\":1}").is_err());
    }

    #[test]
    fn recognizes_all_special_value_tags() {
        for tag in ["-0", "NaN", "+Infinity", "-Infinity"] {
            let text = format!("{{\"value\":{{\"$f64\":\"{tag}\"}}}}");
            let value = parse(&text).expect("special value");
            assert_eq!(stringify(&value).expect("canonical"), text);
        }
    }
}
