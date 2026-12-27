export class CatalogError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CatalogError';
  }
}
export function invalid(message: string): never {
  throw new CatalogError(400, 'INVALID_PARAMETER_VALUE', message);
}
export function denied(message = 'Permission denied'): never {
  throw new CatalogError(403, 'PERMISSION_DENIED', message);
}
export function missing(message: string): never {
  throw new CatalogError(404, 'RESOURCE_DOES_NOT_EXIST', message);
}
export function conflict(message: string): never {
  throw new CatalogError(409, 'RESOURCE_ALREADY_EXISTS', message);
}
export function unsupported(message: string): never {
  throw new CatalogError(501, 'NOT_IMPLEMENTED', message);
}
export function method(): never {
  throw new CatalogError(405, 'METHOD_NOT_ALLOWED', 'Unsupported method for this resource');
}
