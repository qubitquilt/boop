# boop-db

In-cluster Postgres for the boop receiver (BOOP-290). The
receiver connects with the DSN the `boop-db-url` key carries;
the cluster repo's ExternalSecret mirrors that key into the
`boop-secrets` Secret the Deployment reads.

Cloud deployments skip this chart and point `boop-db-url` at a
managed Postgres instance instead — the receiver only sees a
DSN.

## Install

```sh
helm upgrade --install boop-db ./chart/boop-db -n dev-tools
```

Set a real password first (values `auth.password`), then
update the ExternalSecret's `boop-db-url` to match.

## Backup / restore

The receiver's backup loop writes `pg_dump --format=custom`
snapshots to the receiver's /backups PVC. Restore:

```sh
kubectl -n dev-tools exec -i boop-db-0 -- pg_restore \
  --dbname=$POSTGRES_DB --clean --if-exists < boop-YYYY-MM-DD.dump
```
