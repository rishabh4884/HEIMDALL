"""A blind field pipeline input that can only see the requested verified files.

Never follow a path or URL supplied in a target record. Resolve checksums in the
two supported local stores and stage private copies so later cache changes cannot
change an in-flight fit. Synthetic headers must agree with the saved origin.
"""

from __future__ import annotations

import json
import shutil
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path

from .. import __version__
from ..contracts import (
    DataOrigin,
    ErrorCode,
    HeimdallError,
    Observation,
    Origin,
    OriginInfo,
    Provenance,
    ResultOutcome,
    SourceProduct,
    ValueClass,
    measured,
)
from .cache import sha256_file
from .interface import (
    AccessReport,
    DataSource,
    DiscoveryResult,
    RetrievalResult,
    RetrievedProduct,
    SourceDescription,
)
from .local_fits import read_header_summary

SOURCE_ID = "pinned-images"


def locate(service, cache_dir, hashes):
    """Find candidate files by recorded digest in one pass. Verification follows separately."""
    indexed = defaultdict(list)
    for sha in hashes:
        item = service.db.one("SELECT key FROM product_keys WHERE sha256=? LIMIT 1", (sha,))
        if item is not None:
            stored = service.store.get(item["key"])
            if stored and stored.path.is_file():
                indexed[sha].append(stored.path)
    root = Path(cache_dir) / "irsa-spherex"
    for sidecar in root.glob("*/*.json"):
        try:
            if sidecar.stat().st_size > 64 * 1024:
                continue
            metadata = json.loads(sidecar.read_text(encoding="utf-8"))
            sha = metadata.get("sha256") if isinstance(metadata, dict) else None
            path = sidecar.with_suffix(".bin")
            if sha in hashes and path.is_file() and not path.is_symlink():
                indexed[sha].append(path)
        except (OSError, TypeError, ValueError):
            continue
    return indexed


def verified_files(index, products, calibrations, destination=None):
    """Return exactly matched files. A cache hit is insufficient without a byte check."""
    files, missing = {}, []
    pairs = [(r["obs_id"], r["sha256"]) for r in products]
    pairs.extend((r["product_id"], r["checksum"]) for r in calibrations.values())
    for label, sha in pairs:
        for path in index.get(sha, []):
            try:
                test = path
                if destination:
                    test = Path(destination) / (sha + ".fits")
                    shutil.copyfile(path, test)
                if sha256_file(test) == sha:
                    files[sha] = test
                    break
            except FileNotFoundError:
                continue
        if sha not in files:
            missing.append(
                {"id": label, "sha256": sha, "reason": "CHECKSUM_MISMATCH" if index.get(sha) else "MISSING"}
            )
    return files, missing


def _bad(message):
    raise HeimdallError.of(ErrorCode.DATA_MALFORMED, message)


class FrozenImages(DataSource):
    """No target position, predicted track, forced flux or result enters discovery."""

    def __init__(self, products, calibrations, files, synthetic):
        self.files = files
        self.origin = DataOrigin.SYNTHETIC_TEST_FIXTURE if synthetic else DataOrigin.CACHED
        self.calibrations = calibrations
        self.observations = {}
        for product in products:
            obs = product["obs_id"]
            path = files[product["sha256"]]
            try:
                h = read_header_summary(path)
            except (OSError, ValueError, KeyError, TypeError) as exc:
                raise HeimdallError.of(ErrorCode.DATA_MALFORMED, f"{obs} has no usable FITS header.") from exc
            if h["synthetic"] != synthetic:
                _bad(f"The recorded data origin conflicts with the FITS header for {obs}.")
            if (
                not h["observation_id"]
                or h["detector"] not in range(1, 7)
                or obs != f"{h['observation_id']}D{h['detector']}"
            ):
                _bad(f"The exposure identifier or detector disagrees with the FITS header for {obs}.")
            reference = SourceProduct(
                source_id=SOURCE_ID,
                product_id=product.get("product_id") or obs,
                product_version=product.get("product_version"),
                release=product["release"],
                checksum=product["sha256"],
                checksum_algorithm="sha256",
                access_reference=product.get("access_reference"),
            )
            origin = OriginInfo(kind=Origin.SOURCE_REPORTED, source="Verified local FITS header")
            md = {
                "detector": measured(str(h["detector"]), value_class=ValueClass.CATEGORICAL, origin=origin),
                "release": measured(
                    product["release"],
                    value_class=ValueClass.CATEGORICAL,
                    origin=OriginInfo(kind=Origin.SOURCE_REPORTED, source="Saved product release"),
                ),
            }
            if h["mjd"] is not None:
                md["mjd_avg_utc"] = measured(
                    h["mjd"], value_class=ValueClass.TIME, unit="d (MJD, UTC)", origin=origin
                )
            self.observations[obs] = Observation(
                obs_id=obs, source_id=SOURCE_ID, provenance=self._prov((reference,)), metadata=md
            )

    def _prov(self, products=()):
        return Provenance(
            origin=self.origin,
            retrieved_at=datetime.now(UTC),
            software_version=__version__,
            products=products,
            notes="Frozen local inputs verified by SHA-256 before the blind field search.",
        )

    @property
    def source_id(self):
        return SOURCE_ID

    def describe(self):
        return SourceDescription(
            source_id=SOURCE_ID,
            display_name="Verified images from a saved investigation",
            requires_credentials=False,
        )

    def check_access(self):
        return AccessReport(
            source_id=SOURCE_ID, checked_at=datetime.now(UTC), detail=f"{len(self.observations)} local files"
        )

    def discover(self, query):
        return DiscoveryResult(
            outcome=ResultOutcome.OK, observations=tuple(self.observations.values()), provenance=self._prov()
        )

    def retrieve(self, request):
        obs = self.observations.get(request.obs_id)
        if not obs:
            _bad("The requested exposure is not in this image set.")
        product = obs.provenance.products[0]
        return RetrievalResult(
            outcome=ResultOutcome.OK,
            obs_id=obs.obs_id,
            provenance=obs.provenance,
            products=(
                RetrievedProduct(
                    product=product, location=str(self.files[product.checksum]), media_type="application/fits"
                ),
            ),
        )

    def retrieve_calibration(self, kind, detector):
        cal = self.calibrations.get(detector)
        if not cal or kind != "epsf":
            raise HeimdallError.of(
                ErrorCode.RETRIEVAL_FAILED, f"No {kind} calibration was recorded for D{detector}."
            )
        return self.files[cal["checksum"]], SourceProduct(
            source_id=SOURCE_ID,
            product_id=cal["product_id"],
            checksum=cal["checksum"],
            checksum_algorithm="sha256",
            release=cal.get("release"),
            product_version=cal.get("product_version"),
            access_reference=cal.get("access_reference"),
        )
