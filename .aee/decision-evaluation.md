# The decision tier against the deterministic baseline

70 labelled cases, from the whole labelled set.

| | Decision model | Baseline |
| --- | --- | --- |
| Accuracy | 0.9429 | 0.7 |
| Balanced accuracy | 0.9443 | 0.708 |
| Brier score | 0.0873 | 0.1746 |
| Calibration error | 0.178 | 0.1157 |
| Cost | $0.00193 | $0 |
| Cost per case | $0.000028 | $0 |

Positive rate of the labelled set: 0.4714.

**The decision model answers**.

the decision model has a Brier score of 0.0873 against the baseline's 0.1746, and its accuracy is not worse


The decision model was wrong on 4 of 70 cases, the baseline on 21.


1 labelled case(s) say required but the evidence shows a warning and no refusal. Those labels are suspect: gitnom:GITHUB_APP_TOKEN.

### The cases the decision model got wrong

- `boop:JOB_IMAGE`, labelled 0, answered 0.90
- `higharc:AWS_ACCESS_KEY_ID`, labelled 0, answered 0.86
- `higharc:AWS_SECRET_ACCESS_KEY`, labelled 0, answered 0.85
- `higharc:GIT_COMMIT_HASH`, labelled 1, answered 0.41


## Every case

| Case | Label | Model | Baseline |
| --- | --- | --- | --- |
| boop:GITHUB_APP_ID | 1 | 0.78 | 0.95 |
| boop:GITHUB_APP_PRIVATE_KEY | 1 | 0.97 | 0.95 |
| boop:WEBHOOK_SECRET | 1 | 0.79 | 0.95 |
| boop:BOOP_JOB_TOKEN_SECRET | 1 | 0.95 | 0.95 |
| boop:BOOP_SESSION_JWT_SECRET | 1 | 0.97 | 0.95 |
| boop:LOG_LEVEL | 0 | 0.20 | 0.50 |
| boop:BOOP_RUNNER_ISOLATION | 0 | 0.39 | 0.10 |
| boop:BOOP_RUNNER_RUNTIME_CLASS | 0 | 0.17 | 0.50 |
| boop:BOOP_RUNNER_NODE_SELECTOR | 1 | 0.68 | 0.50 |
| boop:PORT | 0 | 0.12 | 0.05 |
| boop:JOB_IMAGE | 0 | 0.90 | 0.05 |
| boop:TARGET_NAMESPACE | 0 | 0.16 | 0.05 |
| boop:RUSTFS_ENDPOINT | 0 | 0.34 | 0.05 |
| boop:BOT_LOGIN | 0 | 0.29 | 0.50 |
| boop:TENANT_PVC_STORAGE_CLASS | 0 | 0.21 | 0.50 |
| boop:BOOP_ADMIN_SESSION_JWT_SECRET | 0 | 0.24 | 0.95 |
| boop:BOOP_API_URL | 0 | 0.25 | 0.50 |
| higharc:AWS_ACCESS_KEY_ID | 0 | 0.86 | 0.95 |
| higharc:AWS_SECRET_ACCESS_KEY | 0 | 0.85 | 0.95 |
| higharc:S3_PREFIX | 1 | 0.85 | 0.95 |
| higharc:GIT_BRANCH | 0 | 0.19 | 0.40 |
| higharc:GIT_COMMIT_HASH | 1 | 0.41 | 0.95 |
| higharc:GIT_TAG | 0 | 0.21 | 0.50 |
| higharc:CLIENT_API_ONLY | 0 | 0.16 | 0.10 |
| higharc:USER_API_ONLY | 0 | 0.18 | 0.10 |
| higharc:ENABLE_OTEL | 0 | 0.17 | 0.10 |
| higharc:DATADOG_ENABLED | 0 | 0.24 | 0.50 |
| higharc:S3_ENV | 0 | 0.34 | 0.05 |
| kaneo:OPENCHAMBER_SERVICE_PORT | 1 | 0.52 | 0.05 |
| kaneo:OPENCHAMBER_SERVICE_TOKEN | 1 | 0.54 | 0.05 |
| booppr:OPENCHAMBER_SERVICE_PORT | 1 | 0.52 | 0.05 |
| booppr:OPENCHAMBER_SERVICE_TOKEN | 1 | 0.54 | 0.05 |
| nvr:GCS_PROJECT_ID | 1 | 0.91 | 0.95 |
| nvr:GCS_BUCKET_NAME | 1 | 0.91 | 0.95 |
| nvr:GCS_KEYFILE_PATH | 1 | 0.91 | 0.95 |
| nvr:SCRYPTED_USER | 1 | 0.74 | 0.50 |
| nvr:SCRYPTED_PASSWORD | 1 | 0.69 | 0.50 |
| nvr:SCRYPTED_HOST | 0 | 0.15 | 0.05 |
| GitLucky:JWT_SECRET | 1 | 0.91 | 0.50 |
| GitLucky:OPEN_HANDS_URL | 0 | 0.16 | 0.05 |
| dayone:GITEA_TOKEN | 1 | 0.85 | 0.95 |
| dayone:GITHUB_TOKEN | 1 | 0.77 | 0.95 |
| dayone:GITEA_API_URL | 0 | 0.16 | 0.05 |
| dayone:BRAIN_SERVICE_URL | 0 | 0.18 | 0.05 |
| dayone:HTTP_PORT | 0 | 0.14 | 0.05 |
| scavenger:STORAGE_PROVIDER | 0 | 0.15 | 0.05 |
| SupaControl:SUPACTL_CONFIG_PASSPHRASE | 1 | 0.50 | 0.95 |
| kan:KAN_API_KEY | 1 | 0.97 | 0.95 |
| kan:KAN_API_BASE_URL | 0 | 0.14 | 0.05 |
| kan:DEBUG | 0 | 0.14 | 0.10 |
| picnic:DATABASE_URL | 1 | 0.96 | 0.95 |
| picnic:AUTH_APPLE_TEAM_ID | 1 | 0.84 | 0.95 |
| picnic:AUTH_APPLE_ID | 1 | 0.83 | 0.95 |
| picnic:AUTH_APPLE_KEY_ID | 1 | 0.83 | 0.95 |
| picnic:AUTH_APPLE_PRIVATE_KEY | 1 | 0.82 | 0.95 |
| picnic:AWS_ACCESS_KEY_ID | 1 | 0.86 | 0.50 |
| picnic:AWS_SECRET_ACCESS_KEY | 1 | 0.85 | 0.50 |
| picnic:AWS_REGION | 0 | 0.18 | 0.05 |
| picnic:S3_ENDPOINT | 0 | 0.19 | 0.50 |
| picnic:S3_BUCKET_NAME | 1 | 0.64 | 0.50 |
| ai:OPENROUTER_API_KEY | 1 | 0.92 | 0.50 |
| crab:DATABASE_URL | 1 | 0.96 | 0.95 |
| crab:TEST_DATABASE_URL | 0 | 0.21 | 0.50 |
| stats:CONSUMER_VIEW_USERNAME | 0 | 0.31 | 0.50 |
| stats:CONSUMER_VIEW_PASSWORD | 0 | 0.21 | 0.50 |
| emdash:EMDASH_URL | 0 | 0.22 | 0.50 |
| emdash:EMDASH_TOKEN | 0 | 0.25 | 0.50 |
| gitnom:GITHUB_APP_TOKEN | 1 | 0.95 | 0.40 |
| gitnom:GITHUB_WEBHOOK_SECRET | 0 | 0.18 | 0.05 |
| gitnom:PORT | 0 | 0.12 | 0.05 |
