use std::{string::String, vec::Vec};
#[cfg(not(target_arch = "wasm32"))]
use std::{borrow::ToOwned, collections::HashMap};

pub const MAX_JSON_INPUT_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq)]
pub enum JVal {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<JVal>),
    Obj(Vec<(String, JVal)>),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JsonError {
    pub message: String,
}

impl JsonError {
    #[cold]
    #[inline(never)]
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl JVal {
    #[must_use]
    pub const fn is_null(&self) -> bool {
        matches!(self, Self::Null)
    }

    #[must_use]
    pub const fn is_bool(&self) -> bool {
        matches!(self, Self::Bool(_))
    }

    #[must_use]
    pub const fn is_number(&self) -> bool {
        matches!(self, Self::Num(_))
    }

    #[must_use]
    pub const fn is_string(&self) -> bool {
        matches!(self, Self::Str(_))
    }

    #[must_use]
    pub const fn as_bool(&self) -> Option<bool> {
        match *self {
            Self::Bool(v) => Some(v),
            _ => None,
        }
    }

    #[must_use]
    pub const fn as_f64(&self) -> Option<f64> {
        match *self {
            Self::Num(v) => Some(v),
            _ => None,
        }
    }

    #[must_use]
    pub fn as_u64(&self) -> Option<u64> {
        let Self::Num(v) = *self else {
            return None;
        };
        if v.is_finite() && v >= 0.0 && v.fract() == 0.0 && v < 18_446_744_073_709_551_616.0 {
            Some(v as u64)
        } else {
            None
        }
    }

    #[must_use]
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }

    #[must_use]
    pub fn as_array(&self) -> Option<&[JVal]> {
        match self {
            Self::Arr(a) => Some(a.as_slice()),
            _ => None,
        }
    }

    pub fn as_array_mut(&mut self) -> Option<&mut Vec<JVal>> {
        match self {
            Self::Arr(a) => Some(a),
            _ => None,
        }
    }

    #[must_use]
    pub fn as_object(&self) -> Option<&[(String, JVal)]> {
        match self {
            Self::Obj(o) => Some(o.as_slice()),
            _ => None,
        }
    }

    pub fn as_object_mut(&mut self) -> Option<&mut Vec<(String, JVal)>> {
        match self {
            Self::Obj(o) => Some(o),
            _ => None,
        }
    }

    #[must_use]
    pub fn get(&self, key: &str) -> Option<&JVal> {
        self.as_object().and_then(|o| obj_get(o, key))
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut JVal> {
        self.as_object_mut().and_then(|o| obj_get_mut(o, key))
    }
}

#[must_use]
pub fn obj_get<'a>(obj: &'a [(String, JVal)], key: &str) -> Option<&'a JVal> {
    obj.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

pub fn obj_get_mut<'a>(obj: &'a mut [(String, JVal)], key: &str) -> Option<&'a mut JVal> {
    obj.iter_mut().find(|(k, _)| k == key).map(|(_, v)| v)
}

#[must_use]
pub fn obj_contains_key(obj: &[(String, JVal)], key: &str) -> bool {
    obj.iter().any(|(k, _)| k == key)
}

pub fn obj_insert(obj: &mut Vec<(String, JVal)>, key: impl Into<String>, value: JVal) {
    let key = key.into();
    if let Some((_, slot)) = obj.iter_mut().find(|(k, _)| k == &key) {
        *slot = value;
    } else {
        obj.push((key, value));
    }
}

pub fn obj_extend(dst: &mut Vec<(String, JVal)>, src: &[(String, JVal)]) {
    for (k, v) in src {
        obj_insert(dst, k.clone(), v.clone());
    }
}

pub fn obj_remove(obj: &mut Vec<(String, JVal)>, key: &str) -> Option<JVal> {
    obj.iter()
        .position(|(k, _)| k == key)
        .map(|idx| obj.remove(idx).1)
}

#[cfg(target_arch = "wasm32")]
#[inline(never)]
pub fn parse(input: &str) -> Result<JVal, JsonError> {
    parse_with_limit(input, MAX_JSON_INPUT_BYTES)
}

#[cfg(target_arch = "wasm32")]
#[inline(never)]
pub fn parse_with_limit(input: &str, max_bytes: usize) -> Result<JVal, JsonError> {
    if input.len() > max_bytes {
        return Err(JsonError::new("JSON input exceeds maximum allowed byte length"));
    }
    let root = js_sys::JSON::parse(input).map_err(|_| JsonError::new("invalid JSON"))?;
    js_to_jval(&root, 0)
}

#[cfg(target_arch = "wasm32")]
#[inline(never)]
fn js_to_jval(v: &wasm_bindgen::JsValue, depth: usize) -> Result<JVal, JsonError> {
    if depth >= 128 {
        return Err(JsonError::new("JSON recursion depth exceeded"));
    }
    if v.is_null() {
        return Ok(JVal::Null);
    }
    if let Some(b) = v.as_bool() {
        return Ok(JVal::Bool(b));
    }
    if let Some(n) = v.as_f64() {
        if !n.is_finite() {
            return Err(JsonError::new("non-finite number overflow in JSON"));
        }
        return Ok(JVal::Num(n));
    }
    if let Some(s) = v.as_string() {
        return Ok(JVal::Str(s));
    }
    if js_sys::Array::is_array(v) {
        let arr = js_sys::Array::from(v);
        let len = arr.length();
        let mut out = Vec::with_capacity(len as usize);
        for i in 0..len {
            out.push(js_to_jval(&arr.get(i), depth + 1)?);
        }
        return Ok(JVal::Arr(out));
    }
    if v.is_object() {
        let keys =
            js_sys::Reflect::own_keys(v).map_err(|_| JsonError::new("invalid JSON object"))?;
        let len = keys.length();
        let mut entries = Vec::with_capacity(len as usize);
        for i in 0..len {
            let key_val = keys.get(i);
            let Some(key) = key_val.as_string() else {
                continue;
            };
            let prop = js_sys::Reflect::get(v, &key_val)
                .map_err(|_| JsonError::new("invalid JSON property"))?;
            entries.push((key, js_to_jval(&prop, depth + 1)?));
        }
        return Ok(JVal::Obj(entries));
    }
    Err(JsonError::new("unsupported JSON value"))
}

#[cfg(not(target_arch = "wasm32"))]
pub fn parse(input: &str) -> Result<JVal, JsonError> {
    parse_with_limit(input, MAX_JSON_INPUT_BYTES)
}

#[cfg(not(target_arch = "wasm32"))]
pub fn parse_with_limit(input: &str, max_bytes: usize) -> Result<JVal, JsonError> {
    if input.len() > max_bytes {
        return Err(JsonError::new("JSON input exceeds maximum allowed byte length"));
    }
    let mut parser = Parser {
        bytes: input.as_bytes(),
        pos: 0,
        depth: 0,
    };
    parser.skip_ws();
    let val = parser.parse_value()?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err(JsonError::new("trailing characters after JSON value"));
    }
    Ok(val)
}

#[cfg(not(target_arch = "wasm32"))]
struct Parser<'a> {
    bytes: &'a [u8],
    pos: usize,
    depth: usize,
}

#[cfg(not(target_arch = "wasm32"))]
impl Parser<'_> {
    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\n' | b'\r') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn next(&mut self) -> Option<u8> {
        let b = self.peek()?;
        self.pos += 1;
        Some(b)
    }

    fn expect_literal(&mut self, lit: &[u8]) -> Result<(), JsonError> {
        if self.bytes[self.pos..].starts_with(lit) {
            self.pos += lit.len();
            Ok(())
        } else {
            Err(JsonError::new("unexpected token in JSON"))
        }
    }

    fn parse_value(&mut self) -> Result<JVal, JsonError> {
        let Some(b) = self.peek() else {
            return Err(JsonError::new("unexpected EOF while parsing JSON"));
        };
        match b {
            b'n' => {
                self.expect_literal(b"null")?;
                Ok(JVal::Null)
            }
            b't' => {
                self.expect_literal(b"true")?;
                Ok(JVal::Bool(true))
            }
            b'f' => {
                self.expect_literal(b"false")?;
                Ok(JVal::Bool(false))
            }
            b'"' => self.parse_string().map(JVal::Str),
            b'[' => self.parse_array(),
            b'{' => self.parse_object(),
            b'-' | b'0'..=b'9' => self.parse_number().map(JVal::Num),
            _ => Err(JsonError::new("unexpected character in JSON")),
        }
    }

    fn parse_array(&mut self) -> Result<JVal, JsonError> {
        if self.depth >= 128 {
            return Err(JsonError::new("JSON recursion depth exceeded"));
        }
        self.pos += 1;
        self.depth += 1;
        let res = (|| {
            self.skip_ws();
            let mut items = Vec::new();
            if self.peek() == Some(b']') {
                self.pos += 1;
                return Ok(JVal::Arr(items));
            }
            loop {
                self.skip_ws();
                items.push(self.parse_value()?);
                self.skip_ws();
                match self.next() {
                    Some(b',') => {}
                    Some(b']') => break,
                    _ => return Err(JsonError::new("expected ',' or ']' in JSON array")),
                }
            }
            Ok(JVal::Arr(items))
        })();
        self.depth -= 1;
        res
    }

    fn parse_object(&mut self) -> Result<JVal, JsonError> {
        if self.depth >= 128 {
            return Err(JsonError::new("JSON recursion depth exceeded"));
        }
        self.pos += 1;
        self.depth += 1;
        let res = (|| {
            self.skip_ws();
            let mut entries: Vec<(String, JVal)> = Vec::new();
            let mut index_by_key: HashMap<String, usize> = HashMap::new();
            if self.peek() == Some(b'}') {
                self.pos += 1;
                return Ok(JVal::Obj(entries));
            }
            loop {
                self.skip_ws();
                if self.peek() != Some(b'"') {
                    return Err(JsonError::new("expected string key in JSON object"));
                }
                let key = self.parse_string()?;
                self.skip_ws();
                if self.next() != Some(b':') {
                    return Err(JsonError::new("expected ':' after JSON object key"));
                }
                self.skip_ws();
                let val = self.parse_value()?;
                if let Some(&existing_idx) = index_by_key.get(&key) {
                    entries[existing_idx].1 = val;
                } else {
                    let idx = entries.len();
                    index_by_key.insert(key.clone(), idx);
                    entries.push((key, val));
                }
                self.skip_ws();
                match self.next() {
                    Some(b',') => {}
                    Some(b'}') => break,
                    _ => return Err(JsonError::new("expected ',' or '}' in JSON object")),
                }
            }
            Ok(JVal::Obj(entries))
        })();
        self.depth -= 1;
        res
    }

    fn parse_hex4(&mut self) -> Result<u16, JsonError> {
        let mut v = 0_u16;
        for _ in 0..4 {
            let b = self
                .next()
                .ok_or_else(|| JsonError::new("unexpected EOF in unicode escape"))?;
            let digit = match b {
                b'0'..=b'9' => b - b'0',
                b'a'..=b'f' => b - b'a' + 10,
                b'A'..=b'F' => b - b'A' + 10,
                _ => return Err(JsonError::new("invalid hex digit in unicode escape")),
            };
            v = (v << 4) | u16::from(digit);
        }
        Ok(v)
    }

    fn parse_string(&mut self) -> Result<String, JsonError> {
        self.pos += 1;
        let start = self.pos;
        let mut fast = true;
        while let Some(&b) = self.bytes.get(self.pos) {
            if b == b'"' {
                let s = core::str::from_utf8(&self.bytes[start..self.pos])
                    .map_err(|_| JsonError::new("invalid UTF-8"))?;
                self.pos += 1;
                return if fast {
                    Ok(s.to_owned())
                } else {
                    Err(JsonError::new("unreachable"))
                };
            }
            if b == b'\\' || b < 0x20 {
                fast = false;
                break;
            }
            self.pos += 1;
        }
        if fast {
            return Err(JsonError::new("unterminated JSON string"));
        }
        self.pos = start;
        let mut out = String::new();
        loop {
            let chunk_start = self.pos;
            while let Some(&b) = self.bytes.get(self.pos) {
                if b == b'"' || b == b'\\' || b < 0x20 {
                    break;
                }
                self.pos += 1;
            }
            if self.pos > chunk_start {
                let chunk = core::str::from_utf8(&self.bytes[chunk_start..self.pos])
                    .map_err(|_| JsonError::new("invalid UTF-8"))?;
                out.push_str(chunk);
            }
            match self.next() {
                Some(b'"') => return Ok(out),
                Some(b'\\') => match self.next() {
                    Some(b'"') => out.push('"'),
                    Some(b'\\') => out.push('\\'),
                    Some(b'/') => out.push('/'),
                    Some(b'b') => out.push('\u{0008}'),
                    Some(b'f') => out.push('\u{000C}'),
                    Some(b'n') => out.push('\n'),
                    Some(b'r') => out.push('\r'),
                    Some(b't') => out.push('\t'),
                    Some(b'u') => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if self.next() != Some(b'\\') || self.next() != Some(b'u') {
                                return Err(JsonError::new("lone high surrogate in JSON string"));
                            }
                            let low = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return Err(JsonError::new("invalid low surrogate in JSON string"));
                            }
                            let cp = 0x10000
                                + ((u32::from(code - 0xD800) << 10) | u32::from(low - 0xDC00));
                            let ch = char::from_u32(cp)
                                .ok_or_else(|| JsonError::new("invalid unicode scalar"))?;
                            out.push(ch);
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            return Err(JsonError::new("lone low surrogate in JSON string"));
                        } else {
                            let ch = char::from_u32(u32::from(code))
                                .ok_or_else(|| JsonError::new("invalid unicode escape"))?;
                            out.push(ch);
                        }
                    }
                    _ => return Err(JsonError::new("invalid escape sequence in JSON string")),
                },
                Some(_) => return Err(JsonError::new("unescaped control character in JSON string")),
                None => return Err(JsonError::new("unterminated JSON string")),
            }
        }
    }

    fn parse_number(&mut self) -> Result<f64, JsonError> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => {
                self.pos += 1;
            }
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err(JsonError::new("invalid JSON number")),
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(JsonError::new("invalid fraction in JSON number"));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(JsonError::new("invalid exponent in JSON number"));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        let s = core::str::from_utf8(&self.bytes[start..self.pos])
            .map_err(|_| JsonError::new("invalid UTF-8 in number"))?;
        let val: f64 = s
            .parse()
            .map_err(|_| JsonError::new("failed to parse JSON number"))?;
        if !val.is_finite() {
            return Err(JsonError::new("non-finite number overflow in JSON"));
        }
        Ok(val)
    }
}

#[inline(never)]
pub fn push_u64_into(out: &mut Vec<u8>, mut v: u64) {
    if v == 0 {
        out.push(b'0');
        return;
    }
    let mut tmp = [0_u8; 20];
    let mut i = tmp.len();
    while v > 0 {
        i -= 1;
        tmp[i] = b'0' + (v % 10) as u8;
        v /= 10;
    }
    out.extend_from_slice(&tmp[i..]);
}

#[inline(never)]
pub fn push_f64_into(out: &mut Vec<u8>, v: f64) {
    if !v.is_finite() {
        out.extend_from_slice(b"null");
        return;
    }
    #[cfg(target_arch = "wasm32")]
    {
        if v == 0.0 && v.is_sign_negative() {
            out.extend_from_slice(b"-0.0");
            return;
        }
        if let Ok(js) = js_sys::Number::from(v).to_string_with_radix(10) {
            let s = String::from(js);
            out.extend_from_slice(s.as_bytes());
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let mut b = ryu::Buffer::new();
        out.extend_from_slice(b.format_finite(v).as_bytes());
    }
}

pub struct JsonWriter {
    buf: Vec<u8>,
    first_stack: Vec<bool>,
}

impl Default for JsonWriter {
    fn default() -> Self {
        Self::new()
    }
}

impl JsonWriter {
    #[must_use]
    pub fn new() -> Self {
        Self::with_capacity(256)
    }

    #[must_use]
    pub fn with_capacity(cap: usize) -> Self {
        Self {
            buf: Vec::with_capacity(cap),
            first_stack: Vec::with_capacity(16),
        }
    }

    #[must_use]
    pub fn finish(self) -> String {
        String::from_utf8(self.buf).unwrap_or_default()
    }

    fn comma_if_needed(&mut self) {
        if let Some(first) = self.first_stack.last_mut() {
            if *first {
                *first = false;
            } else {
                self.buf.push(b',');
            }
        }
    }

    pub fn begin_obj(&mut self) {
        self.comma_if_needed();
        self.buf.push(b'{');
        self.first_stack.push(true);
    }

    pub fn end_obj(&mut self) {
        let _ = self.first_stack.pop();
        self.buf.push(b'}');
    }

    pub fn begin_arr(&mut self) {
        self.comma_if_needed();
        self.buf.push(b'[');
        self.first_stack.push(true);
    }

    pub fn end_arr(&mut self) {
        let _ = self.first_stack.pop();
        self.buf.push(b']');
    }

    pub fn key(&mut self, k: &str) {
        self.key_bytes(k.as_bytes());
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    fn key_bytes(&mut self, k: &[u8]) {
        self.comma_if_needed();
        self.buf.push(b'"');
        self.buf.extend_from_slice(k);
        self.buf.extend_from_slice(b"\":");
        if let Some(first) = self.first_stack.last_mut() {
            *first = true;
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn key_escaped(&mut self, k: &str) {
        self.comma_if_needed();
        self.push_escaped_bytes(k.as_bytes());
        self.buf.push(b':');
        if let Some(first) = self.first_stack.last_mut() {
            *first = true;
        }
    }

    pub fn null(&mut self) {
        self.comma_if_needed();
        self.buf.extend_from_slice(b"null");
    }

    pub fn raw_json(&mut self, raw: &str) {
        self.comma_if_needed();
        self.buf.extend_from_slice(raw.as_bytes());
    }

    pub fn bool(&mut self, v: bool) {
        self.comma_if_needed();
        self.buf
            .extend_from_slice(if v { b"true" } else { b"false" });
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn f64(&mut self, v: f64) {
        self.comma_if_needed();
        push_f64_into(&mut self.buf, v);
    }

    #[inline(never)]
    pub fn tagged_f64(&mut self, v: f64) {
        let tag = if v == 0.0 && v.is_sign_negative() {
            Some("-0")
        } else if v.is_nan() {
            Some("NaN")
        } else if v == f64::INFINITY {
            Some("+Infinity")
        } else if v == f64::NEG_INFINITY {
            Some("-Infinity")
        } else {
            None
        };
        if let Some(tag) = tag {
            self.begin_obj();
            self.field_str("$f64", tag);
            self.end_obj();
        } else {
            self.f64(v);
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn u64(&mut self, v: u64) {
        self.comma_if_needed();
        push_u64_into(&mut self.buf, v);
    }

    pub fn u32(&mut self, v: u32) {
        self.u64(u64::from(v));
    }

    pub fn usize(&mut self, v: usize) {
        self.u64(v as u64);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn str(&mut self, s: &str) {
        self.comma_if_needed();
        self.push_escaped_bytes(s.as_bytes());
    }

    pub fn opt_str(&mut self, s: Option<&str>) {
        match s {
            Some(v) => self.str(v),
            None => self.null(),
        }
    }

    pub fn opt_f64(&mut self, v: Option<f64>) {
        match v {
            Some(x) => self.f64(x),
            None => self.null(),
        }
    }

    pub fn bytes_array(&mut self, bytes: &[u8]) {
        self.begin_arr();
        for &byte in bytes {
            self.u64(u64::from(byte));
        }
        self.end_arr();
    }

    #[inline(never)]
    pub fn f64_words_as_bytes_array(&mut self, words: &[f64]) {
        self.begin_arr();
        for word in words {
            for byte in word.to_le_bytes() {
                self.u64(u64::from(byte));
            }
        }
        self.end_arr();
    }

    #[inline(never)]
    pub fn f64_slice(&mut self, slice: &[f64]) {
        self.begin_arr();
        for &v in slice {
            self.f64(v);
        }
        self.end_arr();
    }

    #[inline(never)]
    pub fn fields_f64(&mut self, keys_csv: &str, vals: &[f64]) {
        for (k, &v) in keys_csv.as_bytes().split(|&b| b == b',').zip(vals) {
            self.key_bytes(k);
            self.f64(v);
        }
    }

    #[inline(never)]
    pub fn fields_bool(&mut self, keys_csv: &str, vals: &[bool]) {
        for (k, &v) in keys_csv.as_bytes().split(|&b| b == b',').zip(vals) {
            self.key_bytes(k);
            self.bool(v);
        }
    }

    #[inline(never)]
    pub fn fields_u64(&mut self, keys_csv: &str, vals: &[u64]) {
        for (k, &v) in keys_csv.as_bytes().split(|&b| b == b',').zip(vals) {
            self.key_bytes(k);
            self.u64(v);
        }
    }

    #[inline(never)]
    pub fn fields_str(&mut self, keys_csv: &str, vals: &[&str]) {
        for (k, &v) in keys_csv.as_bytes().split(|&b| b == b',').zip(vals) {
            self.key_bytes(k);
            self.str(v);
        }
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn field_str(&mut self, k: &str, v: &str) {
        self.key(k);
        self.str(v);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn field_opt_str(&mut self, k: &str, v: Option<&str>) {
        self.key(k);
        self.opt_str(v);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn field_bool(&mut self, k: &str, v: bool) {
        self.key(k);
        self.bool(v);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn field_f64(&mut self, k: &str, v: f64) {
        self.key(k);
        self.f64(v);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn field_opt_f64(&mut self, k: &str, v: Option<f64>) {
        self.key(k);
        self.opt_f64(v);
    }

    #[cfg_attr(target_arch = "wasm32", inline(never))]
    pub fn field_u64(&mut self, k: &str, v: u64) {
        self.key(k);
        self.u64(v);
    }

    pub fn field_u32(&mut self, k: &str, v: u32) {
        self.field_u64(k, u64::from(v));
    }

    pub fn field_usize(&mut self, k: &str, v: usize) {
        self.field_u64(k, v as u64);
    }

    pub fn field_null(&mut self, k: &str) {
        self.key(k);
        self.null();
    }

    pub fn val(&mut self, v: &JVal) {
        match v {
            JVal::Null => self.null(),
            JVal::Bool(b) => self.bool(*b),
            JVal::Num(n) => self.f64(*n),
            JVal::Str(s) => self.str(s),
            JVal::Arr(arr) => {
                self.begin_arr();
                for item in arr {
                    self.val(item);
                }
                self.end_arr();
            }
            JVal::Obj(obj) => {
                self.begin_obj();
                for (k, val) in obj {
                    self.key_escaped(k);
                    self.val(val);
                }
                self.end_obj();
            }
        }
    }

    pub fn field_val(&mut self, k: &str, v: &JVal) {
        self.key(k);
        self.val(v);
    }

    #[inline(never)]
    fn push_escaped_bytes(&mut self, bytes: &[u8]) {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        self.buf.push(b'"');
        let mut last = 0;
        for (i, &b) in bytes.iter().enumerate() {
            let esc: Option<&[u8]> = match b {
                b'"' => Some(b"\\\""),
                b'\\' => Some(b"\\\\"),
                b'\x08' => Some(b"\\b"),
                b'\x0c' => Some(b"\\f"),
                b'\n' => Some(b"\\n"),
                b'\r' => Some(b"\\r"),
                b'\t' => Some(b"\\t"),
                0..=0x1f => None,
                _ => continue,
            };
            if i > last {
                self.buf.extend_from_slice(&bytes[last..i]);
            }
            if let Some(e) = esc {
                self.buf.extend_from_slice(e);
            } else {
                self.buf.extend_from_slice(b"\\u00");
                self.buf.push(HEX[(b >> 4) as usize]);
                self.buf.push(HEX[(b & 0x0f) as usize]);
            }
            last = i + 1;
        }
        if last < bytes.len() {
            self.buf.extend_from_slice(&bytes[last..]);
        }
        self.buf.push(b'"');
    }
}

#[must_use]
pub fn hash_hex(hash: &[u8; 32]) -> String {
    crate::replay::hash_hex(*hash)
}

#[cfg(feature = "std")]
#[must_use]
pub fn from_serde_value(value: &serde_json::Value) -> JVal {
    match value {
        serde_json::Value::Null => JVal::Null,
        serde_json::Value::Bool(b) => JVal::Bool(*b),
        serde_json::Value::Number(n) => n.as_f64().map_or(JVal::Null, JVal::Num),
        serde_json::Value::String(s) => JVal::Str(s.clone()),
        serde_json::Value::Array(a) => JVal::Arr(a.iter().map(from_serde_value).collect()),
        serde_json::Value::Object(o) => JVal::Obj(
            o.iter()
                .map(|(k, v)| (k.clone(), from_serde_value(v)))
                .collect(),
        ),
    }
}

#[cfg(feature = "std")]
#[must_use]
pub fn to_serde_value(value: &JVal) -> serde_json::Value {
    match value {
        JVal::Null => serde_json::Value::Null,
        JVal::Bool(b) => serde_json::Value::Bool(*b),
        JVal::Num(n) => serde_json::Number::from_f64(*n)
            .map_or(serde_json::Value::Null, serde_json::Value::Number),
        JVal::Str(s) => serde_json::Value::String(s.clone()),
        JVal::Arr(a) => serde_json::Value::Array(a.iter().map(to_serde_value).collect()),
        JVal::Obj(o) => {
            let mut map = serde_json::Map::with_capacity(o.len());
            for (k, v) in o {
                map.insert(k.clone(), to_serde_value(v));
            }
            serde_json::Value::Object(map)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_strings_surrogates_numbers_and_objects() {
        let input = r#"{"a":1.5,"b":[true,false,null,-42],"c":"hi\n\"\\u\uD83D\uDE80"}"#;
        let parsed = parse(input).expect("valid json");
        let mut w = JsonWriter::new();
        w.val(&parsed);
        let again = parse(&w.finish()).expect("reparse");
        assert_eq!(parsed, again);
    }

    #[test]
    fn rejects_invalid_json_shapes() {
        assert!(parse("").is_err());
        assert!(parse("{]").is_err());
        assert!(parse("[1,]").is_err());
        assert!(parse("01").is_err());
        assert!(parse("\"\\uD800\"").is_err());
        assert!(parse("123 trailing").is_err());
        assert!(parse("1e500").is_err());
    }

    #[test]
    fn writer_preserves_commas_beyond_depth_64_and_escapes_keys() {
        let mut w = JsonWriter::new();
        w.begin_arr();
        for _ in 0..70 {
            w.begin_arr();
        }
        w.begin_obj();
        w.key_escaped("a\"b\\c\n\x01");
        w.u64(1);
        w.key_escaped("second");
        w.u64(2);
        w.end_obj();
        w.u64(3);
        for _ in 0..70 {
            w.end_arr();
        }
        w.u64(4);
        w.end_arr();
        let text = w.finish();
        let parsed = parse(&text).expect("deep nested json must remain valid");
        let root = parsed.as_array().expect("root array");
        assert_eq!(root.len(), 2);
        assert_eq!(root[1], JVal::Num(4.0));
        let mut cur = &root[0];
        for _ in 0..69 {
            cur = &cur.as_array().expect("nested array")[0];
        }
        let leaf = cur.as_array().expect("innermost array");
        assert_eq!(leaf.len(), 2);
        assert_eq!(leaf[1], JVal::Num(3.0));
        let obj = leaf[0].as_object().expect("innermost object");
        assert_eq!(obj_get(obj, "a\"b\\c\n\x01"), Some(&JVal::Num(1.0)));
        assert_eq!(obj_get(obj, "second"), Some(&JVal::Num(2.0)));
    }

    #[test]
    fn parse_handles_duplicate_keys_and_enforces_byte_limit() {
        let dup = parse(r#"{"x":1,"y":2,"x":3,"z":4}"#).expect("duplicate key json");
        let entries = dup.as_object().expect("object");
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0], (String::from("x"), JVal::Num(3.0)));
        assert_eq!(entries[1], (String::from("y"), JVal::Num(2.0)));
        assert_eq!(entries[2], (String::from("z"), JVal::Num(4.0)));

        assert!(parse_with_limit(r#"{"key":"value"}"#, 8).is_err());
        assert!(parse_with_limit(r#"{"key":"value"}"#, 15).is_ok());

        let mut big = String::from("{");
        for i in 0..2000 {
            if i > 0 {
                big.push(',');
            }
            big.push_str(&std::format!("\"k{i}\":{i}"));
        }
        big.push('}');
        let parsed_big = parse(&big).expect("large object");
        assert_eq!(parsed_big.as_object().unwrap().len(), 2000);
    }
}
