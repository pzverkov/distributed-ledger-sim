# Releasing

Run the Release workflow from `main` with the version already set in the version files and CHANGELOG. `dry_run` builds the files without publishing. Publishing needs the latest Security Checks run on that commit to have passed.

## What a release carries

Go binaries (linux amd64, arm64), the Rust binary (linux amd64, glibc 2.36 or later), the web console as a tarball, one CycloneDX SBOM per component and `SHA256SUMS`.

## Verify a download

```sh
gh attestation verify sim-go-X.Y.Z-linux-amd64 --repo pzverkov/distributed-ledger-sim \
  --signer-workflow pzverkov/distributed-ledger-sim/.github/workflows/release.yml
sha256sum -c SHA256SUMS --ignore-missing
gh release verify vX.Y.Z --repo pzverkov/distributed-ledger-sim
```

Releases before 0.8.0 carry no files. Tags are not signed with a personal key; immutable releases lock each tag and its files.
