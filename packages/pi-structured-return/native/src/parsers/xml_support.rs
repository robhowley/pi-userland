use quick_xml::escape::resolve_xml_entity;
use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use regex::Regex;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
};

// Match literal general entities, skipping comments and quoted DTD text so
// declarations inside either cannot become entities. SYSTEM/PUBLIC and
// parameter entities are never loaded or substituted.
static DTD_TOKENS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?s)<!--.*?-->|<!ENTITY\s+([^\s%<>"']+)\s+(?:"([^"]*)"|'([^']*)')\s*>|"[^"]*"|'[^']*'"#,
    )
    .unwrap()
});
const MAX_ENTITY_COUNT: usize = 100;
const MAX_ENTITY_SIZE: usize = 10_000;
const MAX_ENTITY_EXPANSION: usize = 16 * 1024 * 1024;

fn internal_entities(doctype: &str) -> Result<BTreeMap<String, String>, String> {
    let mut entities = BTreeMap::new();
    let mut count = 0;
    for token in DTD_TOKENS.captures_iter(doctype) {
        let Some(name) = token.get(1) else { continue };
        let value = token.get(2).or_else(|| token.get(3)).unwrap().as_str();
        // Match the previous parser's literal-only support. No recursive or
        // parameter entity expansion, including exponential entity chains.
        if value.contains('&') {
            continue;
        }
        count += 1;
        if count > MAX_ENTITY_COUNT || value.len() > MAX_ENTITY_SIZE {
            return Err("XML internal entity declaration limit exceeded".into());
        }
        entities
            .entry(name.as_str().to_owned())
            .or_insert_with(|| value.to_owned());
    }
    Ok(entities)
}

fn resolve_entity<'a>(
    name: &str,
    entities: &'a BTreeMap<String, String>,
    remaining: &mut usize,
) -> Option<&'a str> {
    if let Some(value) = resolve_xml_entity(name) {
        return Some(value);
    }
    let value = entities.get(name)?;
    *remaining = remaining.checked_sub(value.len())?;
    Some(value)
}

#[derive(Debug, Default)]
pub struct CaseCounts {
    pub tests: usize,
    pub failures: usize,
    pub errors: usize,
    pub skipped: usize,
    pub plain_passes_by_class: BTreeMap<String, usize>,
    named_records: usize,
    // Keep (name, classname, file), not the full passing testcase tree.
    identities: BTreeSet<(String, String, String)>,
}
impl CaseCounts {
    pub fn minimum_tests(&self) -> usize {
        self.tests - self.named_records + self.identities.len()
    }
}

#[derive(Debug, Default)]
pub struct Node {
    pub name: String,
    pub attrs: BTreeMap<String, String>,
    pub text: String,
    pub children: Vec<Node>,
    pub direct_cases: CaseCounts,
}
fn append_node(parent: &mut Node, node: Node) {
    if node.name == "testcase" {
        parent.direct_cases.tests += 1;
        let failure = node.child("failure").is_some();
        let error = node.child("error").is_some();
        let skipped = node.child("skipped").is_some();
        if let Some(name) = node.attr("name").filter(|name| !name.is_empty()) {
            let identity = (
                name.to_owned(),
                node.attr("classname").unwrap_or("").to_owned(),
                node.attr("file").unwrap_or("").to_owned(),
            );
            parent.direct_cases.named_records += 1;
            parent.direct_cases.identities.insert(identity);
        }
        if failure {
            parent.direct_cases.failures += 1;
        }
        if error {
            parent.direct_cases.errors += 1;
        }
        if !failure && !error {
            if skipped {
                parent.direct_cases.skipped += 1;
            }
            // Retain skipped identities/reasons and historical retry diagnostics
            // without treating either as a final failure.
            if !node.children.iter().any(|child| {
                matches!(
                    child.name.as_str(),
                    "skipped" | "flakyFailure" | "flakyError" | "rerunFailure" | "rerunError"
                )
            }) {
                // Count successful cases without retaining their attributes/tree.
                if node.children.is_empty() && node.has_plain_case_attributes() {
                    let class = node.raw_attr("classname").unwrap();
                    *parent
                        .direct_cases
                        .plain_passes_by_class
                        .entry(class.to_owned())
                        .or_default() += 1;
                }
                return;
            }
        }
    }
    parent.children.push(node);
}
impl Node {
    // Default xunit2 records have no testcase content outside outcome children.
    pub fn has_plain_case_attributes(&self) -> bool {
        self.text.is_empty()
            && self.attrs.len() == 3
            && ["name", "classname"].iter().all(|key| {
                self.raw_attr(key)
                    .is_some_and(|value| !value.is_empty() && value == value.trim())
            })
            && self
                .raw_attr("time")
                .and_then(|time| time.parse::<f64>().ok())
                .is_some_and(|time| time.is_finite() && time >= 0.0)
    }

    pub fn attr(&self, name: &str) -> Option<&str> {
        self.raw_attr(name).map(str::trim)
    }
    pub fn raw_attr(&self, name: &str) -> Option<&str> {
        self.attrs.get(name).map(String::as_str)
    }
    pub fn children_named<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Node> {
        self.children.iter().filter(move |n| n.name == name)
    }
    pub fn child(&self, name: &str) -> Option<&Node> {
        self.children.iter().find(|n| n.name == name)
    }
    pub fn body(&self) -> &str {
        self.text.trim()
    }
}
fn start(
    reader: &Reader<&[u8]>,
    event: &BytesStart<'_>,
    entities: &BTreeMap<String, String>,
    remaining: &mut usize,
) -> Result<Node, String> {
    let mut node = Node {
        name: String::from_utf8_lossy(event.name().as_ref()).into_owned(),
        ..Node::default()
    };
    for attr in event.attributes().with_checks(false) {
        let attr = attr.map_err(|e| e.to_string())?;
        let key = String::from_utf8_lossy(attr.key.as_ref()).into_owned();
        let value = attr
            .decode_and_unescape_value_with(reader.decoder(), |name| {
                resolve_entity(name, entities, remaining)
            })
            .map_err(|e| e.to_string())?;
        node.attrs.insert(key, value.into_owned());
    }
    Ok(node)
}
/// Retain structured XML nodes; unlike the legacy JSON-like tree, passing test
/// cases are discarded as soon as their closing tag is seen.
#[cfg(test)]
pub fn parse_xml(source: &str) -> Result<Node, String> {
    let (doc, error) = parse_report_xml(source);
    match error {
        Some(error) => Err(error),
        None => Ok(doc),
    }
}

// Keep completed records on malformed/truncated reports. Open records are
// discarded; only their containing suites/files are retained for navigation.
fn parse_report_xml(source: &str) -> (Node, Option<String>) {
    let mut reader = Reader::from_str(source);
    let mut stack = vec![Node::default()];
    let mut entities = BTreeMap::new();
    let mut remaining = MAX_ENTITY_EXPANSION;
    let parsed = (|| -> Result<(), String> {
        loop {
            match reader.read_event() {
                Ok(Event::DocType(e)) => {
                    let doctype = std::str::from_utf8(e.as_ref()).map_err(|e| e.to_string())?;
                    entities = internal_entities(doctype)?;
                }
                Ok(Event::Start(e)) => stack.push(start(&reader, &e, &entities, &mut remaining)?),
                Ok(Event::Empty(e)) => {
                    let node = start(&reader, &e, &entities, &mut remaining)?;
                    append_node(stack.last_mut().unwrap(), node);
                }
                Ok(Event::Text(e)) => stack.last_mut().unwrap().text.push_str(
                    &e.unescape_with(|name| resolve_entity(name, &entities, &mut remaining))
                        .map_err(|e| e.to_string())?,
                ),
                Ok(Event::CData(e)) => stack
                    .last_mut()
                    .unwrap()
                    .text
                    .push_str(&e.decode().map_err(|e| e.to_string())?),
                Ok(Event::End(_)) => {
                    if stack.len() > 1 {
                        let node = stack.pop().unwrap();
                        append_node(stack.last_mut().unwrap(), node);
                    }
                }
                Ok(Event::Eof) => break,
                Ok(_) => {}
                Err(e) => return Err(e.to_string()),
            }
        }
        if stack.len() != 1 {
            return Err("XML ended before all elements were closed".into());
        }
        Ok(())
    })();
    while stack.len() > 1 {
        let node = stack.pop().unwrap();
        if matches!(
            node.name.as_str(),
            "testsuite" | "testsuites" | "checkstyle" | "file"
        ) {
            append_node(stack.last_mut().unwrap(), node);
        }
    }
    (stack.pop().unwrap(), parsed.err())
}

pub fn read_report(source: &str) -> Result<(Node, Option<String>), String> {
    let xml = std::fs::read_to_string(source).map_err(|error| {
        let kind = if error.kind() == std::io::ErrorKind::NotFound {
            "missing report"
        } else {
            "unreadable report"
        };
        format!("{kind} {source:?}: {error}")
    })?;
    if xml.trim().is_empty() {
        return Err(format!("empty report {source:?}"));
    }
    let (doc, error) = parse_report_xml(&xml);
    let error =
        error.map(|error| format!("malformed XML report {source:?} (partial results): {error}"));
    Ok((doc, error))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unclosed_and_mismatched_elements() {
        for xml in [
            "<root><child>",
            "<root><child/>",
            "<root><child></root></child>",
            "<root></other>",
            "</root>",
        ] {
            assert!(parse_xml(xml).is_err(), "{xml}");
        }
        assert!(parse_xml("<root><child/></root>").is_ok());
    }

    #[test]
    fn entities_are_literal_and_do_not_apply_in_cdata() {
        let doc = parse_xml(
            r#"<!DOCTYPE root [
            <!-- <!ENTITY fake "not a declaration"> -->
            <!ENTITY local "hello">
        ]><root attr="&local; &amp; &#65;">&local;<![CDATA[&local;]]></root>"#,
        )
        .unwrap();
        let root = doc.child("root").unwrap();
        assert_eq!(root.attr("attr"), Some("hello & A"));
        assert_eq!(root.text, "hello&local;");
        assert!(parse_xml(
            r#"<!DOCTYPE root [<!-- <!ENTITY fake "hidden"> -->]><root>&fake;</root>"#
        )
        .is_err());
        assert!(
            parse_xml(r#"<!DOCTYPE root [<!ENTITY local '&local;'>]><root>&local;</root>"#)
                .is_err()
        );
        assert!(parse_xml(
            r#"<!DOCTYPE root [<!ENTITY a 'hello'><!ENTITY b '&a;&a;'>]><root>&b;</root>"#
        )
        .is_err());
    }

    #[test]
    fn entity_declarations_and_expansion_are_bounded() {
        let value = "x".repeat(MAX_ENTITY_SIZE);
        assert!(internal_entities(&format!("root [<!ENTITY local '{value}'>]")).is_ok());
        assert!(internal_entities(&format!("root [<!ENTITY local '{value}x'>]")).is_err());
        let declarations: String = (0..MAX_ENTITY_COUNT)
            .map(|i| format!("<!ENTITY e{i} 'x'>"))
            .collect();
        assert!(internal_entities(&format!("root [{declarations}]")).is_ok());
        assert!(internal_entities(&format!("root [{declarations}<!ENTITY extra 'x'>]")).is_err());
        let references = "&local;".repeat(MAX_ENTITY_EXPANSION / MAX_ENTITY_SIZE + 1);
        let xml = format!("<!DOCTYPE root [<!ENTITY local '{value}'>]><root>{references}</root>");
        assert!(parse_xml(&xml).is_err());
    }

    #[test]
    fn never_resolves_external_or_parameter_entities() {
        for declaration in [
            r#"<!ENTITY ext SYSTEM "file:///etc/passwd">"#,
            r#"<!ENTITY ext SYSTEM "http://127.0.0.1:1/secret">"#,
            r#"<!ENTITY ext PUBLIC "public-id" "file:///etc/passwd">"#,
            r#"<!ENTITY % ext "secret">"#,
        ] {
            let xml = format!("<!DOCTYPE root [{declaration}]><root>&ext;</root>");
            assert!(parse_xml(&xml).is_err(), "{declaration}");
        }
    }
}
