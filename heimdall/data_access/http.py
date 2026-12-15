"""HTTP access with verified TLS, typed failures and bounded retries.

Failure mapping (never "empty result"):
- connection refused, DNS failure     -> ARCHIVE_UNREACHABLE (retried)
- interrupted TLS or incomplete body  -> ARCHIVE_UNREACHABLE (retried on a new connection)
- certificate / other TLS failures    -> ARCHIVE_UNREACHABLE (not retried)
- timeout, HTTP 408/504               -> ARCHIVE_TIMEOUT (retried)
- HTTP 401                            -> AUTHENTICATION_FAILED
- HTTP 403                            -> ACCESS_DENIED
- HTTP 404                            -> RETRIEVAL_FAILED (a listed product was not found; not proof of absence)
- HTTP 429/500/502/503                -> RETRIEVAL_FAILED (retried)
- other non-2xx                       -> RETRIEVAL_FAILED

Error details carry the host only, never full URLs with parameters or
credentials. The transport is injectable so tests never touch the network.
"""

from __future__ import annotations

import http.client
import os
import random
import socket
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass, field

from ..contracts.outcomes import ErrorCode, HeimdallError


@dataclass(frozen=True)
class HttpResponse:
    status: int
    body: bytes
    headers: dict[str, str] = field(default_factory=dict)


class TransportTimeout(Exception):
    pass


class TransportUnreachable(Exception):
    pass


class TransportTlsError(Exception):
    pass


class TransportCertificateError(TransportTlsError):
    """Certificate or hostname validation failed."""


class TransportInterrupted(TransportUnreachable):
    """The connection ended before a complete answer was available."""


def _connection_error(exc: object) -> Exception:
    if isinstance(exc, (socket.timeout, TimeoutError)):
        return TransportTimeout(str(exc))
    if isinstance(exc, ssl.SSLCertVerificationError):
        return TransportCertificateError("Server certificate validation failed")
    if isinstance(exc, (ssl.SSLEOFError, http.client.IncompleteRead, http.client.RemoteDisconnected)):
        return TransportInterrupted("The connection ended before the response was complete")
    if isinstance(exc, ssl.SSLError):
        return TransportTlsError("TLS negotiation or transfer failed")
    return TransportUnreachable(str(exc))


Transport = Callable[[str, str, bytes | None, dict[str, str], float], HttpResponse]


def _ssl_context() -> ssl.SSLContext:
    try:
        import certifi
        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        ctx = ssl.create_default_context()
        if ctx.cert_store_stats().get("x509_ca", 0) == 0 and os.path.exists("/etc/ssl/cert.pem"):
            ctx.load_verify_locations("/etc/ssl/cert.pem")
        return ctx


_CONTEXT: ssl.SSLContext | None = None


def urllib_transport(method: str, url: str, data: bytes | None, headers: dict[str, str], timeout: float, *,
                     max_bytes: int | None = None) -> HttpResponse:
    """A bounded caller receives at most max_bytes + 1 bytes so its validator can reject oversize responses."""
    global _CONTEXT
    if _CONTEXT is None:
        _CONTEXT = _ssl_context()
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout, context=_CONTEXT) as resp:
            body = resp.read() if max_bytes is None else resp.read(max_bytes + 1)
            # HTTPResponse.read(n) can silently return a partial body at EOF.
            # Preserve the intentional one-byte overflow sentinel for callers.
            if max_bytes is not None and len(body) <= max_bytes and getattr(resp, "length", 0):
                raise TransportInterrupted("The response ended before the declared byte count")
            return HttpResponse(status=resp.status, body=body, headers=dict(resp.headers))
    except urllib.error.HTTPError as exc:
        # An HTTPError owns the response socket: read what is needed, then always close it (repeated 5xx/429 answers otherwise leak
        # one open response each until garbage collection).
        try:
            try:
                body = exc.read() if max_bytes is None else exc.read(max_bytes + 1)
            except (OSError, http.client.IncompleteRead):
                body = b""
            return HttpResponse(status=exc.code, body=body, headers=dict(exc.headers or {}))
        finally:
            exc.close()
    except urllib.error.URLError as exc:
        raise _connection_error(exc.reason) from None
    except (OSError, http.client.IncompleteRead) as exc:
        raise _connection_error(exc) from None


_RETRY_STATUS = {408: ErrorCode.ARCHIVE_TIMEOUT, 504: ErrorCode.ARCHIVE_TIMEOUT, 429: ErrorCode.RETRIEVAL_FAILED,
                 500: ErrorCode.RETRIEVAL_FAILED, 502: ErrorCode.RETRIEVAL_FAILED, 503: ErrorCode.RETRIEVAL_FAILED}


class HttpClient:
    def __init__(self, source_id: str, timeout_s: float, max_retries: int, transport: Transport | None = None,
                 sleep: Callable[[float], None] = time.sleep, backoff_s: float = 1.0, offline: bool = False,
                 jitter: float = 0.0, rng: random.Random | None = None) -> None:
        self.source_id = source_id
        self.timeout_s = timeout_s
        self.max_retries = max_retries
        self.transport = transport or urllib_transport
        self.sleep = sleep
        self.backoff_s = backoff_s
        self.offline = offline
        # Random extra delay of up to ``jitter`` x the backoff, so that parallel clients do not retry in lock-step.
        # Zero (the default) keeps backoff deterministic; the IRSA adapter enables it.
        self.jitter = jitter
        self.rng = rng or random.Random()
        self.attempts = 0

    def request(self, method: str, url: str, data: bytes | None = None, headers: dict[str, str] | None = None,
                timeout_s: float | None = None, max_retries: int | None = None) -> HttpResponse:
        """One logical request. ``timeout_s`` and ``max_retries`` override the client defaults for this call (route-specific budgets)."""
        timeout = self.timeout_s if timeout_s is None else timeout_s
        retries = self.max_retries if max_retries is None else max_retries
        host = urllib.parse.urlsplit(url).hostname or "archive"
        if self.offline:
            raise HeimdallError.of(ErrorCode.ARCHIVE_UNREACHABLE, f"offline mode: no network request to {host} is made",
                                   host=host, offline="true")
        last: HeimdallError | None = None
        retry_after: float | None = None
        for attempt in range(retries + 1):
            if attempt:
                # Honour a server Retry-After (rate limiting), bounded to 60 s; otherwise exponential backoff.
                if retry_after is not None:
                    self.sleep(min(retry_after, 60.0))
                else:
                    base = self.backoff_s * 2 ** (attempt - 1)
                    self.sleep(base * (1.0 + self.jitter * self.rng.random()) if self.jitter else base)
            retry_after = None
            self.attempts += 1
            try:
                resp = self.transport(method, url, data, dict(headers or {}), timeout)
            except TransportTimeout:
                last = HeimdallError.of(ErrorCode.ARCHIVE_TIMEOUT, f"request to {host} timed out", host=host, source=self.source_id)
                continue
            except TransportCertificateError:
                raise HeimdallError.of(
                    ErrorCode.ARCHIVE_UNREACHABLE,
                    f"Cannot verify the certificate for {host}. Check the system clock and trusted certificates before retrying.",
                    host=host, source=self.source_id, connection="CERTIFICATE_FAILED",
                ) from None
            except TransportTlsError:
                raise HeimdallError.of(
                    ErrorCode.ARCHIVE_UNREACHABLE,
                    f"The secure connection to {host} failed. Check the network and retry.",
                    host=host, source=self.source_id, connection="TLS_FAILURE",
                ) from None
            except TransportInterrupted:
                last = HeimdallError.of(
                    ErrorCode.ARCHIVE_UNREACHABLE,
                    f"The connection to {host} ended before the transfer finished. Retry the missing data.",
                    host=host, source=self.source_id, connection="INTERRUPTED",
                )
                continue
            except TransportUnreachable:
                last = HeimdallError.of(ErrorCode.ARCHIVE_UNREACHABLE, f"{host} is unreachable", host=host, source=self.source_id)
                continue
            if 200 <= resp.status < 300:
                return resp
            if resp.status == 401:
                raise HeimdallError.of(ErrorCode.AUTHENTICATION_FAILED, f"{host} rejected the credentials (HTTP 401)", host=host)
            if resp.status == 403:
                raise HeimdallError.of(ErrorCode.ACCESS_DENIED, f"{host} denied access (HTTP 403)", host=host)
            if resp.status == 404:
                raise HeimdallError.of(ErrorCode.RETRIEVAL_FAILED, f"{host} did not find the requested product (HTTP 404)",
                                       host=host, http_status="404")
            if resp.status in _RETRY_STATUS:
                last = HeimdallError.of(_RETRY_STATUS[resp.status], f"{host} returned HTTP {resp.status}", host=host,
                                        http_status=str(resp.status))
                value = {k.lower(): v for k, v in resp.headers.items()}.get("retry-after", "")
                retry_after = float(value) if value.strip().isdigit() else None
                if retry_after is not None:  # carried to the durable job so its next attempt also respects the server
                    last = HeimdallError.of(_RETRY_STATUS[resp.status], f"{host} returned HTTP {resp.status}", host=host,
                                            http_status=str(resp.status), retry_after_s=str(int(retry_after)))
                continue
            raise HeimdallError.of(ErrorCode.RETRIEVAL_FAILED, f"{host} returned HTTP {resp.status}", host=host,
                                   http_status=str(resp.status))
        assert last is not None
        raise last
