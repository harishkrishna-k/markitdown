/*
 * MarkItDown Pyodide worker.
 *
 * Owns the Python runtime exclusively: the main thread stays responsive while
 * Pyodide boots and while individual documents are converted.
 */

const PYODIDE_VERSION = "0.27.7";
const PYODIDE_BASE = `https://cdn.jsdelivr.net/pyodide/v${PYODIDE_VERSION}/full/`;
const WORKER_BUILD = "v12-offline-deps";

/* Only what markitdown imports at module load; everything else is on demand. */
const CORE_WASM_PACKAGES = [
  "beautifulsoup4",
  "charset-normalizer",
  "requests",
  "certifi",
];

const CORE_WHEELS = ["markdownify", "defusedxml"];

/* Stable filenames written by scripts/build_wasm_wheel.py into dist/wheels. */
const WHEEL_FILES = {
  markdownify: "markdownify.whl",
  defusedxml: "defusedxml.whl",
  "pdfminer.six": "pdfminer_six.whl",
  pdfplumber: "pdfplumber.whl",
  mammoth: "mammoth.whl",
  cobble: "cobble.whl",
  "python-pptx": "python_pptx.whl",
  openpyxl: "openpyxl.whl",
  "et-xmlfile": "et_xmlfile.whl",
};

/* Per-format extras. Pyodide packages come from the SW cache; pure wheels are
 * fetched from our own origin and unzipped directly (no PyPI lookup at runtime). */
const FORMAT_PACKAGES = {
  ".pdf": {
    wasm: ["cryptography", "six", "typing-extensions", "pillow"],
    wheels: ["pdfminer.six", "pdfplumber"],
  },
  ".docx": { wasm: ["lxml"], wheels: ["mammoth", "cobble"] },
  ".pptx": { wasm: ["lxml", "pillow", "typing-extensions"], wheels: ["python-pptx"] },
  ".xlsx": { wasm: ["pandas"], wheels: ["openpyxl", "et-xmlfile"] },
  ".xls": { wasm: ["pandas", "xlrd"], wheels: [] },
};

const loadedWasm = new Set();
const loadedWheels = new Set();
let markitdownDirty = false;

/* markitdown imports optional parsers at module load time and remembers
 * failures. After fetching a new parser we purge its modules and re-import so
 * the converter sees the newly available dependency. */
const MARKITDOWN_LOADER = String.raw`
import importlib
import sys

for _module_name in [name for name in sys.modules if name == "markitdown" or name.startswith("markitdown.")]:
    sys.modules.pop(_module_name, None)
importlib.invalidate_caches()

from markitdown import MarkItDown, StreamInfo
_markitdown = MarkItDown()
`;

const MAGIKA_STUB = String.raw`
"""Minimal, dependency-free magika stand-in for Pyodide.

markitdown only needs Magika to *guess* stream metadata. We deliberately report
"unknown" so markitdown relies on the extension / MIME type supplied by the
browser (via StreamInfo) instead of trying to load the native ONNX runtime.
"""
import sys
import types

class _StubContent:
    ct_label = "unknown"
    label = "unknown"
    output = None
    mime_type = "application/octet-stream"
    group = "unknown"
    is_text = False
    extensions = []
    score = 0.0

class _StubPrediction:
    label = "unknown"
    ct_label = "unknown"
    output = None
    mime_type = "application/octet-stream"
    group = "unknown"
    is_text = False
    extensions = []
    score = 0.0

class _StubResult:
    status = "ok"
    label = "unknown"
    ct_label = "unknown"
    mime_type = "application/octet-stream"
    group = "unknown"
    is_text = False
    extensions = []
    score = 0.0
    prediction = None
    output = None

_StubContent.output = _StubContent()
_StubPrediction.output = _StubContent()
_StubResult.prediction = _StubPrediction()
_StubResult.output = _StubResult.prediction

class MagikaStatus:
    OK = "ok"
    ERROR = "error"

class Magika:
    def __init__(self, *args, **kwargs):
        pass

    def identify_stream(self, *args, **kwargs):
        return _StubResult()

    def identify_bytes(self, *args, **kwargs):
        return _StubResult()

    def identify_path(self, *args, **kwargs):
        return _StubResult()

    def identify_file(self, *args, **kwargs):
        return _StubResult()

    def identify(self, *args, **kwargs):
        return _StubResult()

def identify_stream(*args, **kwargs):
    return _StubResult()

def identify_bytes(*args, **kwargs):
    return _StubResult()

def identify_path(*args, **kwargs):
    return _StubResult()

_magika_stub = types.ModuleType("magika")
_magika_stub.Magika = Magika
_magika_stub.MagikaStatus = MagikaStatus
_magika_stub.identify_stream = identify_stream
_magika_stub.identify_bytes = identify_bytes
_magika_stub.identify_path = identify_path
_magika_stub.__version__ = "0.0.0+pyodide-stub"
sys.modules["magika"] = _magika_stub
`;

/* python-pptx imports XlsxWriter when its module is loaded, but we only read
 * presentations. A tiny stub keeps that import working without the real wheel. */
const XLSXWRITER_STUB = String.raw`
import sys
import types

_xlsxwriter_stub = types.ModuleType("xlsxwriter")

class Workbook:
    def __init__(self, *args, **kwargs):
        raise RuntimeError("Writing Excel files is not supported in the browser build")

_xlsxwriter_stub.Workbook = Workbook
sys.modules["xlsxwriter"] = _xlsxwriter_stub
`;

let pyodide = null;
let bootPromise = null;
let queue = Promise.resolve();

const BOOT_STEPS = 5;
let bootStep = 0;

function post(message) {
  self.postMessage({ ...message, build: WORKER_BUILD });
}

function status(message, phase = "loading", current = bootStep) {
  bootStep = current;
  post({
    type: "status",
    phase,
    message,
    progress: { current, total: BOOT_STEPS },
  });
}

function relativeUrl(path) {
  return new URL(path, self.location.href).href;
}

function fileExtension(name) {
  const dot = String(name || "").lastIndexOf(".");
  return dot >= 0 ? String(name).slice(dot).toLowerCase() : "";
}

const MIME_TYPES = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".html": "text/html",
  ".htm": "text/html",
  ".csv": "text/csv",
  ".json": "application/json",
  ".xml": "application/xml",
  ".epub": "application/epub+zip",
  ".txt": "text/plain",
};

function friendlyError(error) {
  const raw = error && error.message ? error.message : String(error);
  console.error("[markitdown] conversion error:", raw);

  if (/No module named|required component|required conversion component/i.test(raw)) {
    return "A required conversion component is missing. Reconnect once so it can be cached.";
  }
  if (/MissingDependencyException/i.test(raw)) {
    return "This format needs a parser that is not available in the browser build.";
  }
  if (/UnsupportedFormatException|Unsupported format/i.test(raw)) {
    return "This file format is not supported.";
  }
  if (/magika|onnx/i.test(raw)) {
    return "Format detection failed. Please try a file with a standard extension.";
  }
  if (/Failed to fetch|NetworkError|Load failed/i.test(raw)) {
    return "This format is not cached yet. Reconnect once and try again.";
  }
  if (/JSONDecodeError|SyntaxError/i.test(raw)) {
    return "The file could not be parsed. Check that it is not corrupted.";
  }
  return "Conversion failed. Please check the file and try again.";
}

async function readVersion() {
  const response = await fetch(relativeUrl("./version.json"), { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`version.json is missing (HTTP ${response.status}). Run scripts/build_wasm_wheel.py first.`);
  }
  const version = await response.json();
  if (!version || !version.wheel) {
    throw new Error("version.json does not declare a converter build.");
  }
  return version;
}

async function loadWasmPackages(names) {
  const needed = names.filter((name) => !loadedWasm.has(name));
  if (!needed.length) return 0;
  await pyodide.loadPackage(needed, {
    errorCallback: (message) => console.warn("[markitdown worker]", message),
  });
  for (const name of needed) loadedWasm.add(name);
  return needed.length;
}

function injectRuntimeStubs() {
  pyodide.runPython(MAGIKA_STUB);
  pyodide.runPython(XLSXWRITER_STUB);
}

async function extractWheel(path) {
  const response = await fetch(relativeUrl(path));
  if (!response.ok) {
    throw new Error(`Could not load a required component (HTTP ${response.status}).`);
  }
  pyodide.FS.writeFile("/tmp/markitdown-install.whl", new Uint8Array(await response.arrayBuffer()));
  try {
    await pyodide.runPythonAsync(`
import sys
import sysconfig
import zipfile
site_packages = sysconfig.get_paths()["purelib"]
with zipfile.ZipFile("/tmp/markitdown-install.whl") as archive:
    archive.extractall(site_packages)
if site_packages not in sys.path:
    sys.path.insert(0, site_packages)
`);
  } finally {
    try { pyodide.FS.unlink("/tmp/markitdown-install.whl"); } catch (_) { /* already gone */ }
  }
}

async function installWheels(names) {
  let installed = 0;
  for (const name of names) {
    if (loadedWheels.has(name)) continue;
    const filename = WHEEL_FILES[name];
    if (!filename) throw new Error("A required component is missing.");
    await extractWheel(`wheels/${filename}`);
    loadedWheels.add(name);
    installed += 1;
  }
  return installed;
}

async function ensureFormatPackages(extension) {
  const extras = FORMAT_PACKAGES[extension];
  if (extras) {
    const wasmLoaded = await loadWasmPackages(extras.wasm);
    const wheelsInstalled = await installWheels(extras.wheels);
    if (wasmLoaded || wheelsInstalled) markitdownDirty = true;
  }
  if (markitdownDirty) {
    pyodide.runPython(MARKITDOWN_LOADER);
    markitdownDirty = false;
  }
}

async function boot() {
  if (bootPromise) return bootPromise;

  bootPromise = (async () => {
    try {
      status("Preparing the converter...", "loading", 0);
      importScripts(`${PYODIDE_BASE}pyodide.js`);
      pyodide = await self.loadPyodide({ indexURL: PYODIDE_BASE });

      status("Loading document support...", "loading", 1);
      const version = await readVersion();
      await loadWasmPackages(CORE_WASM_PACKAGES);

      status("Loading parsers...", "loading", 2);
      injectRuntimeStubs();
      await installWheels(CORE_WHEELS);

      status("Finishing setup...", "loading", 3);
      await extractWheel(version.wheel);

      status("Starting the converter...", "loading", 4);
      pyodide.runPython(MARKITDOWN_LOADER);

      status("Offline ready", "ready", 5);
      post({ type: "ready", version });
      return version;
    } catch (error) {
      status("Converter failed to start", "error");
      post({ type: "fatal", message: friendlyError(error) });
      throw error;
    }
  })();

  return bootPromise;
}

async function convert({ id, name, mimeType, buffer }) {
  const extension = fileExtension(name);
  const mime = mimeType || MIME_TYPES[extension] || "application/octet-stream";
  await ensureFormatPackages(extension);
  const inputPath = `/tmp/markitdown-input-${String(id).replace(/[^a-zA-Z0-9_-]/g, "")}.bin`;

  pyodide.FS.writeFile(inputPath, new Uint8Array(buffer));
  pyodide.globals.set("md_input_path", inputPath);
  pyodide.globals.set("md_file_name", name);
  pyodide.globals.set("md_extension", extension);
  pyodide.globals.set("md_mimetype", mime);

  const started = performance.now();
  try {
    const markdown = pyodide.runPython(`
import io
from markitdown import StreamInfo
with open(md_input_path, "rb") as handle:
    raw_data = handle.read()
stream_info = StreamInfo(extension=md_extension, filename=md_file_name, mimetype=md_mimetype)
try:
    text_content = _markitdown.convert_stream(
        io.BytesIO(raw_data), stream_info=stream_info
    ).text_content
except Exception as conversion_error:
    if md_extension in (".txt", ".text", ".md", ".markdown"):
        from js import console
        console.warn("Plain-text conversion failed in markitdown; decoding directly:", str(conversion_error))
        text_content = raw_data.decode("utf-8", errors="replace")
    else:
        raise
text_content
`);
    const text = typeof markdown === "string" ? markdown : String(markdown);
    return {
      id,
      name,
      markdown: text,
      stats: {
        chars: text.length,
        words: (text.match(/\S+/g) || []).length,
        timeMs: Math.round(performance.now() - started),
      },
    };
  } finally {
    for (const key of ["md_input_path", "md_file_name", "md_extension", "md_mimetype"]) {
      pyodide.globals.delete(key);
    }
    try { pyodide.FS.unlink(inputPath); } catch (_) { /* already gone */ }
  }
}

self.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || message.type !== "convert") return;

  console.log("[markitdown] received conversion", message.id, message.name);
  post({ type: "converting", id: message.id });

  queue = queue.then(async () => {
    try {
      await boot();
      const result = await convert(message);
      post({ type: "result", ...result });
    } catch (error) {
      post({
        type: "error",
        id: message.id,
        name: message.name,
        message: friendlyError(error),
      });
    }
  });
});

/* Start booting immediately so the status pill reflects real progress. */
boot().catch(() => {});
