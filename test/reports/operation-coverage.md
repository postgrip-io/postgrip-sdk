# Unified SDK operation coverage

Contract bundle: `ccd84bb9fcfa81d0a9ecfcca6ca92b95e1a1f7c6761ccb976964a7810c43f837`

| Operations | Documented | SDK-generated | cURL | Protocol exceptions | Recorded-tested | Nightly-owned | Pre-release-owned | Production-smoke-owned |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 203 | 203 | 203 | 194 | 9 | 203 | 138 | 63 | 2 |

| Plane | Operations | cURL | Protocol exceptions | Recorded-tested |
| --- | ---: | ---: | ---: | ---: |
| Agent | 53 | 44 | 9 | 53 |
| Worker | 22 | 22 | 0 | 22 |
| Service | 128 | 128 | 0 | 128 |

Every operation is documented, owned by generated clients in all three languages, and exercised by a recorded runner. Protocol exceptions are visible and are not counted as cURL coverage. Live columns are cadence ownership only; passing live evidence is carried by workflow cleanup-ledger artifacts.
