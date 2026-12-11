//! The detailed parser accepts older object shapes, not contradictory copies
//! of the same JSON field. Value's default last-key-wins policy can otherwise
//! turn a duplicated failure_count or example status into a passing report.
use serde::de::{Error, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};
use std::fmt;

struct Field(Value);
impl<'de> Deserialize<'de> for Field {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        d.deserialize_any(Fields).map(Field)
    }
}

struct Fields;
impl<'de> Visitor<'de> for Fields {
    type Value = Value;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("JSON with unique field names")
    }
    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_f64<E>(self, v: f64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut items = Vec::new();
        while let Some(Field(v)) = seq.next_element()? {
            items.push(v);
        }
        Ok(Value::Array(items))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        let mut fields = Map::new();
        while let Some(k) = map.next_key::<String>()? {
            if fields.contains_key(&k) {
                return Err(A::Error::custom("duplicate RSpec JSON field"));
            }
            let Field(v) = map.next_value()?;
            fields.insert(k, v);
        }
        Ok(Value::Object(fields))
    }
}

pub(super) fn parse(source: &str) -> Result<Value, String> {
    let normalized = super::super::json_support::json_source(source);
    serde_json::from_str::<Field>(&normalized)
        .map(|f| f.0)
        .map_err(|e| e.to_string())
}
