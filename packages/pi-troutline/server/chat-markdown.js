/* global document, location, URL */
(() => {
  const { Lexer, Tokenizer } = globalThis.marked ?? {};
  if (!Lexer || !Tokenizer) return;

  // Marked accepts missing cells, discards surplus cells and can consume prose
  // after a table. Count source separators (including escape parity) first.
  function pipeColumns(line) {
    line = line.trim();
    let pipes = 0;
    let trailing = false;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '\\') i++;
      else if (line[i] === '|') {
        pipes++;
        trailing = i === line.length - 1;
      }
    }
    return pipes ? pipes + 1 - Number(line.startsWith('|')) - Number(trailing) : null;
  }

  function splitsCode(tokens) {
    return tokens.some((token) =>
      token.type === 'codespan'
        ? pipeColumns(token.raw) !== null
        : token.tokens && splitsCode(token.tokens),
    );
  }

  class TranscriptTokenizer extends Tokenizer {
    link(source) {
      const token = super.link(source);
      // Marked also emits link tokens for references, bare URLs and autolinks.
      if (token?.type === 'link') token.explicitLink = true;
      return token;
    }

    table(source) {
      // Use the pinned GFM grammar for the candidate's block boundaries. End
      // the candidate before the first pipeless row, even without a blank line.
      const match = this.rules.block.table.exec(source);
      if (!match || !match[2].includes('|') || !match[1].includes('|')) return;
      const lines = match[0].split('\n');
      const columns = pipeColumns(lines[0]);
      let valid = columns > 0 && columns <= 20 && pipeColumns(lines[1]) === columns;
      let end = 2;
      for (; end < lines.length; end++) {
        const width = pipeColumns(lines[end]);
        if (width === null) break;
        if (width !== columns) valid = false;
      }
      const raw = lines.slice(0, end).join('\n');
      if (
        valid &&
        (end - 1) * columns <= 512 &&
        !lines
          .slice(0, end)
          .some((line) => line.includes('`') && splitsCode(Lexer.lexInline(line, { gfm: true })))
      ) {
        const table = super.table(raw);
        if (table) return table;
      }
      return { type: 'literal', raw };
    }
  }

  const transcriptLexer = () => new Lexer({ gfm: true, tokenizer: new TranscriptTokenizer() });

  // Require an explicit HTTPS DNS authority, not one repaired by the URL parser.
  // This excludes credentials, empty hosts, authority escapes and IP spellings.
  const dnsAuthority =
    /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)(?::[1-9]\d{0,4})?(?=[/?#]|$)/i;
  const localHost =
    /(?:^|\.)(?:localhost|local|localdomain|lan|internal|intranet|corp|home|home\.arpa)$/i;
  const invisible = /[\p{Other}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u;

  function citationUrl({ raw, href, text }) {
    // Marked can trim non-space whitespace before we see href.
    if (!text.trim() || invisible.test(raw) || /[^\S ]/u.test(raw)) return;
    // Don't let URL reinterpret backslashes. Marked leaves entities in href;
    // don't guess whether they were meant as literal text.
    if (/[\p{White_Space}<>\\]/u.test(href) || /&(?:#\w+|[a-z]\w*);/i.test(href)) return;
    const authority = dnsAuthority.exec(href);
    if (!authority) return;
    try {
      // Inspect escapes for invisible characters without using the decoded URL.
      if (invisible.test(decodeURIComponent(href))) return;
      const url = new URL(href);
      if (
        url.hostname !== authority[1].toLowerCase() ||
        localHost.test(url.hostname) ||
        url.hostname === location.hostname.toLowerCase().replace(/\.$/, '')
      )
        return;
      return url;
    } catch {
      // Invalid or ambiguously encoded destination: leave the citation untouched.
    }
  }

  function citation(token, url) {
    const link = document.createElement('a');
    link.className = 'chat-citation';
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.referrerPolicy = 'no-referrer';
    const label = document.createElement('bdi');
    appendInline(label, token.tokens, false);
    link.setAttribute('aria-label', label.textContent + ' (' + url.host + ', opens in new tab)');
    const arrow = document.createElement('span');
    arrow.setAttribute('aria-hidden', 'true');
    arrow.textContent = '↗';
    link.append(label, arrow);

    const details = document.createElement('details');
    details.className = 'chat-link-address';
    const summary = document.createElement('summary');
    summary.textContent = url.host;
    summary.setAttribute(
      'aria-label',
      'Inspect URL for ' + label.textContent + ' (' + url.host + ')',
    );
    const address = document.createElement('textarea');
    address.readOnly = true;
    address.rows = 3;
    address.dir = 'ltr';
    address.value = url.href;
    address.setAttribute('aria-label', 'Full link address');
    address.addEventListener('focus', () => address.select());
    details.append(summary, address);
    return [link, ' ', details];
  }

  function hasInlineHtml(tokens) {
    return tokens.some(
      (token) => token.type === 'html' || (token.tokens && hasInlineHtml(token.tokens)),
    );
  }

  function appendInline(parent, tokens, allowLinks = true) {
    for (const token of tokens) {
      if (token.type === 'strong' || token.type === 'em') {
        const element = document.createElement(token.type);
        appendInline(element, token.tokens, allowLinks);
        parent.append(element);
        continue;
      }
      if (token.type === 'codespan') {
        const code = document.createElement('code');
        code.textContent = token.text;
        parent.append(code);
        continue;
      }
      const url = allowLinks && token.explicitLink && citationUrl(token);
      if (url) parent.append(...citation(token, url));
      else parent.append(token.raw);
    }
  }

  function appendSimpleList(parent, block, links) {
    const rawItems = block.items.map((item) => item.raw).join('');
    // Marked can attach the following newline to the list but not its last item.
    const trailing = block.raw.slice(rawItems.length);
    if (!block.raw.startsWith(rawItems) || !/^\n*$/.test(trailing)) return parent.append(block.raw);

    // Render one source line per item, plus its literal marker and blank lines.
    const items = [];
    for (const item of block.items) {
      const line = /^( {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+)([^\n]+)(\n[ \t\n]*)?$/.exec(item.raw);
      const [content, ...separators] = item.tokens;
      if (
        !line ||
        item.task ||
        (content?.type !== 'text' && content?.type !== 'paragraph') ||
        separators.some((token) => token.type !== 'space') ||
        !content.tokens ||
        hasInlineHtml(content.tokens)
      )
        return parent.append(block.raw);

      const [, prefix, source, ending = ''] = line;
      let tokens = content.tokens;
      const normalized = tokens.map((token) => token.raw).join('');
      if (normalized !== source) {
        // Marked expands tabs in list items. Re-lex only that mismatch, with
        // the row's definitions so references stay literal rather than splitting.
        if (
          !source.includes('\t') ||
          normalized.replace(/ +/g, ' ') !== source.replace(/[ \t]+/g, ' ')
        )
          return parent.append(block.raw);
        const lexer = transcriptLexer();
        lexer.tokens.links = links;
        tokens = lexer.inlineTokens(source);
        if (tokens.map((token) => token.raw).join('') !== source || hasInlineHtml(tokens))
          return parent.append(block.raw);
      }
      items.push({ prefix, tokens, ending });
    }
    for (const { prefix, tokens, ending } of items) {
      parent.append(prefix);
      appendInline(parent, tokens);
      parent.append(ending);
    }
    parent.append(trailing);
  }

  function appendTable(parent, block) {
    const scroller = document.createElement('div');
    scroller.className = 'chat-table';
    scroller.tabIndex = 0;
    scroller.setAttribute('role', 'region');
    scroller.setAttribute('aria-label', 'Scrollable table');
    const table = document.createElement('table');
    for (const [header, rows] of [
      [true, [block.header]],
      [false, block.rows],
    ]) {
      if (!rows.length) continue;
      const section = document.createElement(header ? 'thead' : 'tbody');
      for (const row of rows) {
        const tr = document.createElement('tr');
        for (const cell of row) {
          const td = document.createElement(header ? 'th' : 'td');
          if (header) td.scope = 'col';
          if (cell.align) td.style.textAlign = cell.align;
          if (hasInlineHtml(cell.tokens)) td.textContent = cell.text;
          else appendInline(td, cell.tokens);
          tr.append(td);
        }
        section.append(tr);
      }
      table.append(section);
    }
    scroller.append(table);
    parent.append(scroller);
  }

  function looksLikeBrokenTable(text) {
    // Invalid delimiters can be parsed as prose, but escaped pipes aren't separators.
    const lines = text.split('\n');
    return lines.some((line, i) => {
      if (i === 0) return false;
      const delimiter = /^[ \t|:]*(-.*)/.exec(line)?.[1];
      return (
        delimiter !== undefined &&
        pipeColumns(delimiter) !== null &&
        pipeColumns(lines[i - 1]) !== null
      );
    });
  }

  globalThis.renderAssistantMarkdown = (text) => {
    if (text.length > 16_384 || !/[*_[|`]/.test(text)) return null;
    try {
      const source = text.replace(/\r\n?/g, '\n');
      let blocks = transcriptLexer().lex(source);
      let repairedList;
      const raw = blocks.map((block) => block.raw).join('');
      if (raw !== source) {
        // Marked can replace a list's terminal tab with a newline in block.raw.
        if (
          !source.endsWith('\t') ||
          raw !== source.slice(0, -1) + '\n' ||
          blocks.at(-1)?.type !== 'list'
        )
          return null;
        blocks = transcriptLexer().lex(source + '\n');
        const space = blocks.at(-1);
        repairedList = blocks.at(-2);
        if (space?.type !== 'space' || space.raw !== '\t\n' || repairedList?.type !== 'list')
          return null;
        space.raw = space.raw.slice(0, -1);
        if (blocks.map((block) => block.raw).join('') !== source) return null;
      }
      const fragment = document.createDocumentFragment();
      for (const block of blocks) {
        if (block.type === 'table') appendTable(fragment, block);
        else if (block.type === 'list') {
          const before = fragment.childElementCount;
          appendSimpleList(fragment, block, blocks.links);
          // The retry only helps when the final list itself can be formatted.
          if (block === repairedList && fragment.childElementCount === before) return null;
        } else if (
          block.type === 'paragraph' &&
          !hasInlineHtml(block.tokens) &&
          !looksLikeBrokenTable(block.text) &&
          block.raw.startsWith(block.text) &&
          block.tokens.map((token) => token.raw).join('') === block.text
        ) {
          appendInline(fragment, block.tokens);
          fragment.append(block.raw.slice(block.text.length));
        } else fragment.append(block.raw);
      }
      return fragment.childElementCount ? fragment : null;
    } catch {
      return null;
    }
  };
})();
