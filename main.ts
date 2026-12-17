import fs from 'node:fs';

const NEEDS_QUOTE = /[,"\n\r]/;
const ESC_RE = /[\x00-\x1f"\\]/;

function csvQuote(str) {
  if (!NEEDS_QUOTE.test(str)) return str;
  if (str.indexOf('"') === -1) return '"' + str + '"';
  return '"' + str.replaceAll('"', '""') + '"';
}

function quoteArray(arr) {
  const n = arr.length;
  if (n === 0) return '[]';
  // Fast path for long string arrays: avoid building an intermediate JSON string before doubling quotes.
  if (n >= 16 && typeof arr[0] === 'string') {
    const parts = new Array(n + 2);
    parts[0] = '"[';
    for (let i = 0; i < n; i++) {
      const v = arr[i];
      if (typeof v !== 'string') return csvQuote(JSON.stringify(arr));
      if (!ESC_RE.test(v)) {
        parts[i + 1] = i === 0 ? '""' + v + '""' : ',""' + v + '""';
      } else {
        const js = JSON.stringify(v);
        const qjs = js.indexOf('"') === -1 ? js : js.replaceAll('"', '""');
        parts[i + 1] = i === 0 ? qjs : ',' + qjs;
      }
    }
    parts[n + 1] = ']"';
    return parts.join('');
  }
  return csvQuote(JSON.stringify(arr));
}

function makeNode(name) {
  return { c: null, id: -1, name };
}

function flattenJsonToCsv(rawJson) {
  const rows = JSON.parse(rawJson);
  const rowCount = rows.length;
  if (rowCount === 0) return '\n';

  const root = makeNode('');
  root.c = Object.create(null);
  const nameToId = Object.create(null);
  const colNames = [];

  function visitCollect(obj, parent) {
    const isRoot = parent === root;
    let children = parent.c;
    if (children === null) children = parent.c = Object.create(null);
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = obj[k];
      let node = children[k];
      if (node === undefined) {
        node = makeNode(isRoot ? k : parent.name + '.' + k);
        children[k] = node;
      }
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        visitCollect(v, node);
      } else if (node.id === -1) {
        let id = nameToId[node.name];
        if (id === undefined) {
          id = colNames.length;
          colNames.push(node.name);
          nameToId[node.name] = id;
        }
        node.id = id;
      }
    }
  }

  // Pass 1: walk parsed rows via a key-path trie to collect unique column names.
  for (let r = 0; r < rowCount; r++) {
    visitCollect(rows[r], root);
  }

  const numCols = colNames.length;
  if (numCols === 0) {
    return '\n'.repeat(rowCount + 1);
  }

  // Sort column names by UTF-16 code units and replace each trie node's ID with its sorted index.
  const sortedNames = colNames.slice().sort();
  const idToSorted = new Int32Array(numCols);
  const headerCells = new Array(numCols);
  for (let i = 0; i < numCols; i++) {
    const name = sortedNames[i];
    idToSorted[nameToId[name]] = i;
    headerCells[i] = csvQuote(name);
  }

  function assignSorted(node) {
    if (node.id !== -1) node.id = idToSorted[node.id];
    const ch = node.c;
    if (ch !== null) {
      const keys = Object.keys(ch);
      for (let i = 0; i < keys.length; i++) assignSorted(ch[keys[i]]);
    }
  }
  assignSorted(root);

  const rowBuf = new Array(numCols).fill('');
  const touched = new Int32Array(numCols);
  const commas = ','.repeat(numCols - 1);
  let touchedLen = 0;

  function visitFormat(obj, parent) {
    const children = parent.c;
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const v = obj[k];
      const node = children[k];
      const t = typeof v;
      if (t === 'string') {
        const idx = node.id;
        rowBuf[idx] = csvQuote(v);
        touched[touchedLen++] = idx;
      } else if (t === 'object') {
        if (v === null) {
          // Track null leaf indices for sparse row assembly without writing '' into rowBuf.
          touched[touchedLen++] = node.id;
        } else if (Array.isArray(v)) {
          const idx = node.id;
          rowBuf[idx] = quoteArray(v);
          touched[touchedLen++] = idx;
        } else {
          visitFormat(v, node);
        }
      } else if (t === 'number') {
        const idx = node.id;
        rowBuf[idx] = String(v);
        touched[touchedLen++] = idx;
      } else {
        const idx = node.id;
        rowBuf[idx] = v ? 'true' : 'false';
        touched[touchedLen++] = idx;
      }
    }
  }

  // Pass 2: format cells into sorted rowBuf and flush 1024-row chunks into out.
  let out = headerCells.join(',') + '\n';
  let chunk = '';

  for (let r = 0; r < rowCount; r++) {
    touchedLen = 0;
    visitFormat(rows[r], root);

    if (touchedLen === 0) {
      chunk += commas;
    } else if (touchedLen * 4 > numCols) {
      chunk += rowBuf.join(',');
      for (let j = 0; j < touchedLen; j++) {
        rowBuf[touched[j]] = '';
      }
    } else {
      // Insertion sort avoids TypedArray.subarray().sort() overhead on sparse rows.
      for (let i = 1; i < touchedLen; i++) {
        const x = touched[i];
        let j = i - 1;
        while (j >= 0 && touched[j] > x) {
          touched[j + 1] = touched[j];
          j--;
        }
        touched[j + 1] = x;
      }
      let pos = 0;
      for (let j = 0; j < touchedLen; j++) {
        const idx = touched[j];
        if (idx > pos) chunk += commas.slice(0, idx - pos);
        chunk += rowBuf[idx];
        rowBuf[idx] = '';
        pos = idx;
      }
      if (numCols - 1 > pos) chunk += commas.slice(0, numCols - 1 - pos);
    }
    chunk += '\n';

    if ((r & 1023) === 1023) {
      out += chunk;
      chunk = '';
    }
  }

  if (chunk.length > 0) out += chunk;
  return out;
}

function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  let names;
  try {
    names = fs.readdirSync(inputDir);
  } catch {
    names = [];
  }

  const inFiles = [];
  for (let i = 0; i < names.length; i++) {
    if (names[i].endsWith('.in')) inFiles.push(names[i]);
  }

  if (inFiles.length > 0) {
    fs.mkdirSync(outputDir, { recursive: true });
    const inPrefix = inputDir.endsWith('/') ? inputDir : inputDir + '/';
    const outPrefix = outputDir.endsWith('/') ? outputDir : outputDir + '/';
    for (let i = 0; i < inFiles.length; i++) {
      const name = inFiles[i];
      const raw = fs.readFileSync(inPrefix + name, 'utf8');
      const out = flattenJsonToCsv(raw);
      fs.writeFileSync(outPrefix + name.slice(0, -3) + '.out', out, 'utf8');
    }
    return;
  }

  const chunks = [];
  process.stdin.on('data', (chunk) => chunks.push(chunk));
  process.stdin.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    process.stdout.write(flattenJsonToCsv(raw));
  });
}

main();
