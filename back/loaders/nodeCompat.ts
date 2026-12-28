// Compatibility patch for newer Node.js versions where buffer.SlowBuffer
// has been removed. Some dependencies (jsonwebtoken -> jwa ->
// buffer-equal-constant-time) still access SlowBuffer.prototype at load time.
const nodeBuffer = require('buffer') as typeof import('buffer') & {
  SlowBuffer?: new (size: number) => Buffer;
};

if (typeof nodeBuffer.SlowBuffer !== 'function') {
  const SlowBufferCompat = function SlowBufferCompat(size: number) {
    return Buffer.allocUnsafe(size);
  };
  nodeBuffer.SlowBuffer = SlowBufferCompat as any;
}
