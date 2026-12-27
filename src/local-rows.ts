import { resolve } from 'node:path';
import { isStorageLocationWithin } from 'iceberg-typescript/server';
import { localFileIO, type FileIO } from 'iceberg-typescript/storage';
import { IcebergTable } from 'iceberg-typescript';
import { denied, invalid, unsupported } from './errors.js';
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
      const { DeltaTable } = await import('delta-typescript');
      const delta = await DeltaTable.open(base, { allowExternalFiles: false });
      context?.setSnapshot(delta.metadata.id + '@' + String(delta.version));
      yield* delta.scan({ signal });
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
    context?.setSnapshot(table.metadata_location);
    const iceberg = await IcebergTable.fromMetadata(check(table.metadata_location), io);
    yield* iceberg.scan({ signal });
  };
}
