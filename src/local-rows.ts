import { resolve } from 'node:path';
import { isStorageLocationWithin } from 'iceberg-typescript/server';
import { localFileIO, type FileIO } from 'iceberg-typescript/storage';
import { IcebergTable } from 'iceberg-typescript';
import { stringifyIcebergJson } from 'iceberg-typescript/metadata';
import { denied, invalid, missing, unsupported } from './errors.js';
import { deltaProjection } from './delta-projection.js';
import { location } from './locations.js';
import type { TableInfo, Row, RowReadContext } from './types.js';

/** Scan registered Delta and Iceberg datasets inside a trusted local warehouse. */
export function localRows(warehouse: string) {
  const root = location(warehouse.startsWith('file:') ? warehouse : resolve(warehouse));
  return async function* read(
    table: TableInfo,
    signal: AbortSignal,
    context?: RowReadContext,
  ): AsyncGenerator<Row> {
    const base = table.storage_location;
    if (!base || !isStorageLocationWithin(root, base)) denied('Choose a table inside the local warehouse');
    if (table.data_source_format === 'DELTA') {
      const { DeltaTable, DeltaVersionError } = await import('delta-typescript');
      const current = await DeltaTable.open(base, { allowExternalFiles: false });
      const version = context?.requestedVersion;
      if (version === undefined) {
        context?.setSnapshot(current.metadata.id + '@' + String(current.version));
        yield* current.scan({ signal });
        return;
      }
      const delta =
        version === current.version
          ? current
          : await current.atVersion(version).catch((error) => {
              if (error instanceof DeltaVersionError) missing('Delta version is unavailable');
              throw error;
            });
      const metadata = current.metadata;
      const historical = delta.metadata;
      if (historical.id !== metadata.id) missing('Delta version belongs to another table');
      context?.setSnapshot(
        JSON.stringify([metadata.id, String(version), metadata.schemaString]),
        delta.version,
      );
      if (historical.schemaString === metadata.schemaString) yield* delta.scan({ signal });
      else {
        const align = deltaProjection(delta.schema, current.schema);
        for await (const row of delta.scan({ signal })) yield align(row);
      }
      return;
    }
    if (table.data_source_format !== 'ICEBERG') unsupported('Local scans support Delta and Iceberg tables');
    if (!table.metadata_location) invalid('Register an Iceberg metadata location for this table');
    function check(path: string) {
      if (!isStorageLocationWithin(base!, path)) denied('Iceberg data must be inside the registered table');
      return path;
    }
    const io: FileIO = {
      read: (path, abort) => localFileIO.read(check(path), abort ?? signal),
      readRange: (path, offset, length, size, abort) =>
        localFileIO.readRange!(check(path), offset, length, size, abort ?? signal),
      size: (path, abort) => localFileIO.size!(check(path), abort ?? signal),
    };
    const iceberg = await IcebergTable.fromMetadata(check(table.metadata_location), io);
    const snapshotId = context?.requestedVersion;
    if (snapshotId !== undefined) {
      const selected = iceberg.metadata.snapshots?.find((snapshot) => snapshot['snapshot-id'] === snapshotId);
      if (!selected) missing('Iceberg snapshot is unavailable');
      const source = [
        iceberg.uuid() ?? base,
        String(snapshotId),
        selected['manifest-list'] ?? selected.manifests,
        iceberg.schema,
      ];
      context?.setSnapshot(stringifyIcebergJson(source), selected['snapshot-id']);
      yield* iceberg.scan({ signal, snapshotId, useSnapshotSchema: false });
      return;
    }
    context?.setSnapshot(table.metadata_location);
    yield* iceberg.scan({ signal });
  };
}
