use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use std::collections::BTreeMap;

#[derive(Debug, Default)]
pub struct CaseCounts {
    pub tests: usize,
    pub failures: usize,
    pub errors: usize,
    pub skipped: usize,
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
        if node.child("failure").is_some() {
            parent.direct_cases.failures += 1;
        } else if node.child("error").is_some() {
            parent.direct_cases.errors += 1;
        } else {
            if node.child("skipped").is_some() {
                parent.direct_cases.skipped += 1;
            }
            // Count successful cases without retaining their attributes/tree.
            return;
        }
    }
    parent.children.push(node);
}
impl Node {
    pub fn attr(&self, name: &str) -> Option<&str> {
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
    pub fn has_object_shape(&self) -> bool {
        !self.attrs.is_empty() || !self.children.is_empty()
    }
}
fn start(reader: &Reader<&[u8]>, event: &BytesStart<'_>) -> Result<Node, String> {
    let mut node = Node {
        name: String::from_utf8_lossy(event.name().as_ref()).into_owned(),
        ..Node::default()
    };
    for attr in event.attributes().with_checks(false) {
        let attr = attr.map_err(|e| e.to_string())?;
        let key = String::from_utf8_lossy(attr.key.as_ref()).into_owned();
        let value = attr
            .decode_and_unescape_value(reader.decoder())
            .map_err(|e| e.to_string())?;
        node.attrs.insert(key, value.trim().to_owned());
    }
    Ok(node)
}
/// Retain structured XML nodes; unlike the legacy JSON-like tree, passing test
/// cases are discarded as soon as their closing tag is seen.
pub fn parse_xml(source: &str) -> Result<Node, String> {
    let mut reader = Reader::from_str(source);
    reader.config_mut().check_end_names = false;
    let mut stack = vec![Node::default()];
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => stack.push(start(&reader, &e)?),
            Ok(Event::Empty(e)) => {
                let node = start(&reader, &e)?;
                append_node(stack.last_mut().unwrap(), node);
            }
            Ok(Event::Text(e)) => stack
                .last_mut()
                .unwrap()
                .text
                .push_str(&e.unescape().map_err(|e| e.to_string())?),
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
    while stack.len() > 1 {
        let node = stack.pop().unwrap();
        append_node(stack.last_mut().unwrap(), node);
    }
    Ok(stack.pop().unwrap())
}
