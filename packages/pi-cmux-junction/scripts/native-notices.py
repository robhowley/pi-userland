#!/usr/bin/env python3
"""Generate/check native attribution with Python 3.11+, the release rustc, and HTTPS."""

import argparse
import hashlib
from html.parser import HTMLParser
import io
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tomllib
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
NOTICE = re.compile(
    r"^(license|licence|copying|copyright|notice|authors)([._-]|$)", re.I
)
NOTICE_DIRECTORY = re.compile(
    r"^(licenses?|licences?|copying|copyright|notices?)$", re.I
)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def inventory_digest(packages):
    # Match native-package.mjs: sorted, tab-separated locked external identities.
    return sha(
        "".join(
            sorted(
                "\t".join(p[key] for key in ("name", "version", "source", "checksum"))
                + "\n"
                for p in packages
                if "source" in p
            )
        ).encode()
    )


def normalize(text):
    return "\n".join(line.rstrip() for line in text.splitlines()).strip()


class LibraryHTML(HTMLParser):
    """Keep all rendered library inventory text, replacing only preformatted bodies."""

    def __init__(self, add):
        super().__init__(convert_charrefs=True)
        self.add = add
        self.active = False
        self.pre = None
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag == "body":
            self.active = True
        if not self.active:
            return
        if tag == "pre":
            self.pre = []
        elif tag in {"p", "h1", "h2", "h3", "div", "li", "summary"}:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag == "pre":
            self.parts.append(" -> " + self.add("".join(self.pre)) + "\n")
            self.pre = None
        elif tag in {"p", "h1", "h2", "h3", "div", "li", "summary"}:
            self.parts.append("\n")

    def handle_data(self, data):
        if self.pre is not None:
            self.pre.append(data)
        elif self.active and data.strip():
            self.parts.append(data)


def generate():
    rustc = os.environ.get("RUSTC", "rustc")
    compiler = subprocess.check_output([rustc, "-vV"], text=True).strip()
    fields = dict(
        line.split(": ", 1) for line in compiler.splitlines()[1:] if ": " in line
    )
    commit = fields["commit-hash"]
    sysroot = Path(
        subprocess.check_output([rustc, "--print", "sysroot"], text=True).strip()
    )
    docs = sysroot / "share/doc/rust"
    cache = (
        Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
        / "pi-junction-notices"
    )
    cache.mkdir(parents=True, exist_ok=True)

    def download(url, filename):
        path = cache / filename
        if not path.exists():
            with urllib.request.urlopen(url, timeout=60) as response:
                path.write_bytes(response.read())
        return path.read_bytes()

    bodies = {}
    by_id = {}
    sections = []

    def body(text):
        text = normalize(text)
        if not text:
            raise ValueError("Empty attribution text")
        # Whitespace-only variants share a body; spelling and punctuation do not.
        key = " ".join(text.split())
        if key not in bodies:
            identifier = f"T{len(bodies) + 1:03}"
            bodies[key] = (identifier, text)
            by_id[identifier] = text
        return bodies[key][0]

    def add(text):
        text = normalize(text)
        # Split only explicit license boundaries, preserving every character other
        # than whitespace. Copyrights, appendices and exceptions remain in order.
        for pattern in (
            r"TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION.*?END OF TERMS AND CONDITIONS",
            r"Permission is hereby granted.*?OTHER\s+DEALINGS\s+IN\s+THE\s+SOFTWARE\.",
        ):
            match = re.search(pattern, text, re.S)
            if match:
                references = " + ".join(
                    (
                        [add(text[: match.start()])]
                        if text[: match.start()].strip()
                        else []
                    )
                    + [body(match.group())]
                    + (
                        [add(text[match.end() :])]
                        if text[match.end() :].strip()
                        else []
                    )
                )
                restored = " ".join(by_id[ref] for ref in references.split(" + "))
                if restored.split() != text.split():
                    raise ValueError("Notice deduplication lost source text")
                return references
        return body(text)

    def crates(lock, label, already_covered=()):
        packages = [
            p
            for p in tomllib.loads(lock.decode())["package"]
            if "source" in p and f"{p['name']}-{p['version']}" not in already_covered
        ]
        lines = [label]
        for package in sorted(packages, key=lambda p: (p["name"], p["version"])):
            name, version = package["name"], package["version"]
            if (
                package["source"]
                != "registry+https://github.com/rust-lang/crates.io-index"
            ):
                raise ValueError(f"Unreviewed dependency source: {package['source']}")
            filename = f"{name}-{version}.crate"
            cargo_home = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo"))
            cached = list((cargo_home / "registry/cache").glob(f"*/{filename}"))
            archive = (
                cached[0].read_bytes()
                if cached
                else download(
                    f"https://static.crates.io/crates/{name}/{filename}", filename
                )
            )
            if sha(archive) != package["checksum"]:
                raise ValueError(f"Registry checksum mismatch: {filename}")
            with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
                prefix = f"{name}-{version}/"
                manifest = tomllib.loads(
                    tar.extractfile(prefix + "Cargo.toml").read().decode()
                )["package"]
                if (manifest["name"], manifest["version"]) != (name, version):
                    raise ValueError(f"Manifest identity mismatch: {filename}")
                lines += [
                    "",
                    f"{name} {version}",
                    f"License expression: {manifest.get('license', '(see license-file)')}",
                    f"Source: https://crates.io/crates/{name}/{version}",
                    f"Archive SHA-256: {package['checksum']}",
                    f"Repository: {manifest.get('repository', '(not specified)')}",
                    f"Authors: {', '.join(manifest.get('authors', [])) or '(see notices)'}",
                ]
                count = 0
                for member in sorted(tar.getmembers(), key=lambda m: m.name):
                    path = member.name.removeprefix(prefix)
                    parts = Path(path).parts
                    is_notice = NOTICE.search(parts[-1]) or any(
                        NOTICE_DIRECTORY.fullmatch(p) for p in parts[:-1]
                    )
                    if member.isfile() and (
                        is_notice or path == manifest.get("license-file")
                    ):
                        data = tar.extractfile(member).read()
                        lines.append(
                            f"  {path} (SHA-256 {sha(data)}) -> {add(data.decode())}"
                        )
                        count += 1
                if not count:
                    raise ValueError(
                        f"No notices found for {filename}; review its source"
                    )
        return "\n".join(lines)

    lock = (ROOT / "native/Cargo.lock").read_bytes()
    own_name = tomllib.loads((ROOT / "native/Cargo.toml").read_text())["package"][
        "name"
    ]
    for package in tomllib.loads(lock.decode())["package"]:
        if "source" not in package and package["name"] != own_name:
            raise ValueError(f"Unreviewed local dependency: {package['name']}")
    sections.append(
        crates(
            lock,
            "1. LOCKED NATIVE CARGO COMPONENTS (all targets, including build dependencies)",
        )
    )
    library_html = (docs / "COPYRIGHT-library.html").read_bytes()
    parser = LibraryHTML(add)
    parser.feed(library_html.decode())
    rendered = normalize("".join(parser.parts))
    rendered = re.sub(r"\n[ \t]*\n+", "\n\n", rendered)
    sections.append("2. RUST STANDARD LIBRARY DISTRIBUTION INVENTORY\n\n" + rendered)
    library_url = (
        f"https://raw.githubusercontent.com/rust-lang/rust/{commit}/library/Cargo.lock"
    )
    library_lock = download(library_url, f"rust-{commit}-library.lock")
    covered = re.findall(r"<h3>📦 ([^<]+)</h3>", library_html.decode())
    if not covered:
        raise ValueError("Unrecognized Rust library inventory format")
    sections.append(
        crates(
            library_lock,
            "3. RUST LIBRARY LOCKFILE SUPPLEMENT (packages absent from section 2)",
            covered,
        )
    )
    # In-tree exceptions refer to these SPDX texts without reproducing them in HTML.
    lines = ["4. RUST IN-TREE LICENSE TERMS"]
    in_tree = library_html.decode().split('<h2 id="out-of-tree-dependencies">')[0]
    expressions = re.findall(r"<p><b>License:</b> ([^<]+)</p>", in_tree)
    if (
        not expressions
        or '<h2 id="out-of-tree-dependencies">' not in library_html.decode()
    ):
        raise ValueError("Unrecognized Rust in-tree inventory format")
    identifiers = sorted(
        set(re.findall(r"[A-Za-z0-9][A-Za-z0-9.+-]*", " ".join(expressions)))
        - {"OR", "AND", "WITH"}
    )
    for identifier in identifiers:
        path = docs / "licenses" / f"{identifier}.txt"
        data = path.read_bytes()
        lines.append(f"{identifier} (SHA-256 {sha(data)}) -> {add(data.decode())}")
    sections.append("\n".join(lines))
    header = f"""THIRD-PARTY LICENSES AND NOTICES
pi-cmux-junction native workspace coordinator

Generated by scripts/native-notices.py; the package's own license is in LICENSE.
Rust release: {compiler.splitlines()[0].removeprefix("rustc ")}
Rust commit: {commit}
Locked third-party inventory SHA-256: {inventory_digest(tomllib.loads(lock.decode())["package"])}
Rust COPYRIGHT-library.html SHA-256: {sha(library_html)}
Rust library lock source: {library_url}
Rust library Cargo.lock SHA-256: {sha(library_lock)}

Scope: all registry dependencies locked for the distributed native source,
including build and target-conditional dependencies, plus the linked Rust standard
library. rustc, Cargo, LLVM tools and their whole-distribution inventory are not
shipped. The library-only distribution inventory is retained without target or
dead-code pruning. Its lockfile supplement also covers optional backtrace crates
missing from that inventory. This conservative library superset includes notices
for other targets and test/build dependencies, not a claim that all are linked.

Complete notice files and in-tree copyright/exception mappings are retained.
Identical terms (ignoring whitespace only) share a text below. MIT preambles and
copyrights are mapped separately from permission/warranty terms, in source order.
Source hashes identify original bytes, before line-ending/whitespace normalization.
See native/NOTICES.md for regeneration, scope evidence and limitations.
"""
    texts = "\n\n".join(
        f"[{identifier}]\n{text}" for identifier, text in bodies.values()
    )
    return (
        header
        + "\n"
        + "\n\n".join(sections)
        + "\n\n5. SHARED LICENSE AND NOTICE TEXTS\n\n"
        + texts
        + "\n"
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check", action="store_true", help="fail if checked-in notices differ"
    )
    args = parser.parse_args()
    output = generate()
    path = ROOT / "THIRD_PARTY_LICENSES.txt"
    if args.check:
        if path.read_text() != output:
            raise SystemExit(
                "Native notices are stale. Run python3 scripts/native-notices.py with the release rustc."
            )
        print(
            "Native notices match locked archives and the installed Rust library inventory."
        )
    else:
        path.write_text(output)
        print(
            f"Wrote {path.name}: {len(output.splitlines())} lines, {len(output.encode())} bytes"
        )


if __name__ == "__main__":
    main()
