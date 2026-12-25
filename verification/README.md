# Verifying the 0.1.0 npm archive

The `gitHead` field of the [registry entry](https://registry.npmjs.org/kunavo-mcp/0.1.0), `a68884d183ba349a2068efb2d2d2e31d102a1cb7`, belongs to the original publishing workspace. It does not resolve in this standalone repository. Use the [public source snapshot](https://github.com/cooldk/kunavo-mcp/tree/49a48d31ad31b6e704af1391677faed4cd6428f1) to reproduce the package.

| Check | Expected result |
| --- | --- |
| Package | `kunavo-mcp@0.1.0` |
| Public commit | `49a48d31ad31b6e704af1391677faed4cd6428f1` |
| Toolchain | Linux arm64, Node 24.24.0, npm 11.21.3, TypeScript 5.9.3 |
| Tarball size | 62,623 bytes |
| SHA-256 | `5ea5d6b6f68860452cfd99ec08810679ad924afe84204f11bbd43780e0a336a9` |

## Reproduce

Review the [build script](rebuild-0.1.0.sh). Use a POSIX host with Bash, Git, curl, Python 3 and Docker. Run these commands from the repository root. No Kunavo credentials are needed.

~~~sh
docker pull node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
bash verification/rebuild-0.1.0.sh
~~~

The script checks the registry SHA-512 integrity field and the SHA-256 above. It fetches dependencies from the public lockfile with lifecycle scripts disabled. Two clean, network-disabled builds compile the 11 JavaScript files and 11 type declarations. The packaged README, license, package manifest and server manifest come from that same snapshot. The executable is mode 0755 and the other files are mode 0644. Both `npm pack` archives must compare byte for byte with the original using `cmp`.

This checks reproducibility of the published bytes. The public and publishing repositories have different commit histories. Matching the archive cannot authenticate an original builder or establish identical lockfiles across repositories. The script never runs the server or sends a model request.
