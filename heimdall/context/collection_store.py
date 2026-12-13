"""Local result storage and bounded background collection for independent surveys."""

from __future__ import annotations

import json
import os
import threading
from collections import OrderedDict
from pathlib import Path

from ..dataservice.schemas import digest


class CollectionStore:
    """Two in-process collections at most. Immutable successes persist, interrupted queries can reuse completed raw responses."""

    folder: str
    initial: str

    def __init__(self, settings, *, transport=None):
        self.settings = settings
        self.transport = transport
        self.root = Path(settings.state_dir) / self.folder
        self._lock = threading.RLock()
        self._current = OrderedDict()

    def _read(self, key):
        path = self.root / (key + ".json")
        if not path.is_file():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            value = data.pop("record_sha256", None)
            if data["key"] == key and digest(data, 64) == value:
                return data | {"record_sha256": value, "stored": True}
        except (OSError, ValueError, KeyError, TypeError):
            pass
        return None

    def _save(self, output):
        self.root.mkdir(parents=True, exist_ok=True)
        path = self.root / (output["key"] + ".json")
        temp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
        data = output | {"record_sha256": digest(output, 64)}
        temp.write_text(json.dumps(data, allow_nan=False, separators=(",", ":")), encoding="utf-8")
        os.replace(temp, path)
        return data

    def _run(self, base: dict, *, collect=False, background=False) -> dict:
        key = base["key"]
        with self._lock:
            prior = self._current.get(key) or self._read(key)
            if not collect or (prior and prior["status"] in ("COLLECTING", "COMPLETED")):
                return prior or base
            if sum(v["status"] == "COLLECTING" for v in self._current.values()) >= 2:
                return base | {"status": "BUSY", "reason": "Two sky positions are already being processed. Retry when one completes."}
            while len(self._current) >= 8:
                old = next(k for k, v in self._current.items() if v["status"] != "COLLECTING")
                del self._current[old]
            pending = base | {"status": "COLLECTING", "active": self.initial}
            self._current[key] = pending
            if background:
                threading.Thread(target=self._collect, args=(base, prior), name=self.folder, daemon=True).start()
                return pending
        return self._collect(base, prior)
