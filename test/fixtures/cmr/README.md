# CMR granule fixtures — recorded real, never casually re-record

Recorded **2026-12-22T02:36Z** from CMR (HTTP 200 both, live):

- `vj109-2026-12-20.json` —
  `https://cmr.earthdata.nasa.gov/search/granules.umm_json?short_name=VJ109_NRT&version=2&temporal=2026-12-20T00:00:00Z,2026-12-21T00:00:00Z&page_size=2000&sort_key%5B%5D=-start_date`
  (raw page 295,991 B, hits 146)
- `myd09-2026-12-20.json` —
  `https://cmr.earthdata.nasa.gov/search/granules.umm_json?short_name=MYD09&version=6.1NRT&temporal=2026-12-20T00:00:00Z,2026-12-21T00:00:00Z&page_size=2000&sort_key%5B%5D=-start_date`
  (raw page 324,432 B, hits 161)

Both files are **trimmed from the full page**: newest-first 40 of the 146 /
161 items (the newest-first window matters most to the compositor); `hits`
and `took` are the raw page's, so the fixture carries a real
`hits > items.length` mismatch — the index logs its first-page-kept rule on
it. Item structure is verbatim UMM-JSON (`meta`/`umm`; 5-point closed
GPolygons throughout the recorded pages).

Same rule as the FAA fixtures: these are pinned shapes. Do not re-record
without rererecording deliberately — granules churn and delete out of the
NRT collections after ~7 days, so the exact payloads can never be fetched
again.
