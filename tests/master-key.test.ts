import { test } from 'node:test';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { canonicalKey, keyWords, newMasterKey, parseMasterKey } from '../src/master-key';
import { toBase64 } from '../src/protocol';
test('BIP39 256-bit vector, checksum and old key compatibility', () => {
 const old = toBase64(new Uint8Array(32));
 const words = Array(23).fill('abandon').concat('art').join(' ');
 assert.equal(keyWords(old), words); assert.equal(canonicalKey(words), old);
 assert.deepEqual(parseMasterKey(' '+words.toUpperCase().split(' ').join('\n')+' '), new Uint8Array(32));
 assert.throws(() => parseMasterKey(Array(24).fill('abandon').join(' ')));
 assert.throws(() => parseMasterKey('abandon '.repeat(11)+'about'));
 assert.equal(newMasterKey().split(' ').length, 24);
});
test('QR roundtrip is offline and preserves the key', () => {
 const words = newMasterKey(), qr = QRCode.create(words, { errorCorrectionLevel: 'M' });
 const scale=6, margin=4, width=(qr.modules.size+margin*2)*scale;
 const pixels=new Uint8ClampedArray(width*width*4).fill(255);
 for(let y=0;y<qr.modules.size;y++) for(let x=0;x<qr.modules.size;x++) {
  if(!qr.modules.get(y,x)) continue;
  for(let dy=0;dy<scale;dy++) for(let dx=0;dx<scale;dx++) {
   const i=(((y+margin)*scale+dy)*width+(x+margin)*scale+dx)*4;
   pixels[i]=pixels[i+1]=pixels[i+2]=0;
  }
 }
 const decoded=jsQR(pixels,width,width); assert.ok(decoded);
 assert.equal(canonicalKey(decoded.data),canonicalKey(words));
});
