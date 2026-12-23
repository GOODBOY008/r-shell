# russh 0.65.4

R-Shell needs the per-user signature update described in
[OpenSSH PROTOCOL §1.10](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL).
The published client already processes two EXT_INFO messages. It does not
request the update or expose the full list needed to pick an agent signature.

The baseline is the [0.65.4 crate](https://crates.io/crates/russh/0.65.4)
with SHA-256 `569d8c45e20c123af2fc5ecb4803fde0a98572449ba4c24ed97741d7b02fedf7`.
Its `src/` tree was copied verbatim before the local patch. The license is
from [the corresponding upstream commit](https://github.com/warp-tech/russh/blob/4977b1afba8802137ac93f3e2c8bf916c35f437c/LICENSE.txt).
The manifest omits standalone examples, benchmarks and integration test targets.

Compare the local changes with a verified copy of the upstream crate from
the repository root. Only two Rust files should differ.

```sh
diff -ru /path/to/russh-0.65.4/src src-tauri/vendor/russh/src
```

- `negotiation.rs` records whether the peer advertised `ext-info-s`.
- `client/mod.rs` requests `ext-info-in-auth@openssh.com` after initial
  NEWKEYS and exposes the existing session's latest `server-sig-algs`.

The root manifest still requests the upstream version range. Review
security releases when updating the lockfile and port the two changes if
needed. Remove the Cargo patch once both capabilities are available upstream.
Keep the OpenSSH integration tests and the agent refusal tests when updating.
