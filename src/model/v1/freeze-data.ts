export function freezeData<T>(data: T): T {
  if (data !== null && typeof data === 'object' && !Object.isFrozen(data)) {
    Object.values(data).forEach(freezeData);
    Object.freeze(data);
  }
  return data;
}
