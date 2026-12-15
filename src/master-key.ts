import { entropyToMnemonic, mnemonicToEntropy } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { fromBase64, toBase64 } from './protocol';
export function parseMasterKey(input: string): Uint8Array {
  const value = input.trim();
  try {
    if (/\s/.test(value)) {
      const words = value.toLowerCase().split(/\s+/).join(' ');
      if (words.split(' ').length !== 24) throw new Error();
      const bytes = mnemonicToEntropy(words, wordlist);
      if (bytes.length !== 32) throw new Error();
      return bytes;
    }
    const bytes = fromBase64(value);
    if (bytes.length === 32 && toBase64(bytes) === value) return bytes;
  } catch { /* Never echo the submitted secret. */ }
  throw new Error('Нужны 24 слова в правильном порядке с верной контрольной суммой или старый ключ Base64.');
}
export function keyWords(value: string): string { return entropyToMnemonic(parseMasterKey(value), wordlist); }
export function newMasterKey(): string { return entropyToMnemonic(crypto.getRandomValues(new Uint8Array(32)), wordlist); }
export function canonicalKey(value: string): string { return toBase64(parseMasterKey(value)); }
