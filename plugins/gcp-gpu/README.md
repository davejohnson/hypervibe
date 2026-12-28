# @hypervibe/plugin-gcp-gpu

First-party Hypervibe plugin (`apiVersion: 2`) that adds declarative NVIDIA L4 GPU support for Google Cloud Run services while keeping OpenTofu execution, encrypted state, plan approvals, IAM review, and teardown inside Hypervibe core.

## Install

```bash
hypervibe plugin add @hypervibe/plugin-gcp-gpu
```

From a local Hypervibe checkout:

```bash
npm run build:plugins
hypervibe plugin add ./plugins/gcp-gpu
```

## Example service spec

```json
{
  "workloadKind": "web",
  "public": false,
  "cpu": "8",
  "memory": "32Gi",
  "minInstances": 0,
  "maxInstances": 4,
  "concurrency": 1,
  "healthCheckPath": "/health",
  "extensions": {
    "gcp-gpu": {
      "accelerator": "nvidia-l4",
      "count": 1,
      "zonalRedundancyDisabled": true,
      "timeoutSeconds": 900,
      "invokers": [
        "serviceAccount:marqr-runtime@my-project.iam.gserviceaccount.com"
      ]
    }
  }
}
```

## Validation rules

- Requires `hosting.provider === "cloudrun"` and `workloadKind === "web"`.
- Requires a Cloud Run L4 GPU region: `us-central1`, `europe-west1`, `europe-west4`, `asia-southeast1`, or `asia-south1`.
- Enforces Cloud Run's joint CPU/memory GPU limits: `4` vCPU (`16Gi`), `6` vCPU (`16Gi`–`24Gi`), or `8` vCPU (`16Gi`–`32Gi`).
- Rejects `allUsers` and `allAuthenticatedUsers` in `invokers` and requires `public: false` whenever private invokers are declared.
- Fails closed on machines where `@hypervibe/plugin-gcp-gpu` is not installed so GPU settings are never silently stripped.
