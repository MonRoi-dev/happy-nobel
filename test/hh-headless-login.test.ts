import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  normalizeRuPhoneForHhInput,
  parseHhCookiesInput,
} from '../src/modules/hh-hybrid/hh-headless-login.helper.ts';

describe('HH.ru headless login helpers', () => {
  it('parses bare hhtoken, Cookie header string, and JSON cookie array', () => {
    const bare = parseHhCookiesInput('AbCdEf1234567890_token_value');
    assert.equal(bare.length, 1);
    assert.equal(bare[0]?.name, 'hhtoken');
    assert.equal(bare[0]?.value, 'AbCdEf1234567890_token_value');
    assert.equal(bare[0]?.domain, '.hh.ru');

    const header = parseHhCookiesInput('Cookie: _xsrf=abc123; hhtoken=tok999888777; regions=1');
    assert.equal(header.length, 3);
    assert.equal(header.find((c) => c.name === 'hhtoken')?.value, 'tok999888777');

    const json = parseHhCookiesInput(
      JSON.stringify([
        { name: 'hhtoken', value: 'json_tok_12345', domain: '.hh.ru', path: '/', secure: true },
        { name: 'other', value: 'ignored', domain: '.example.com' },
      ])
    );
    assert.equal(json.length, 1);
    assert.equal(json[0]?.value, 'json_tok_12345');

    assert.equal(parseHhCookiesInput('invalid short').length, 0);
    assert.equal(parseHhCookiesInput('foo=bar; baz=qux').length, 0);
  });

  it('normalizes Russian phone numbers for HH.ru national input', () => {
    assert.equal(normalizeRuPhoneForHhInput('+7 (999) 123-45-67'), '9991234567');
    assert.equal(normalizeRuPhoneForHhInput('89991234567'), '9991234567');
    assert.equal(normalizeRuPhoneForHhInput('9991234567'), '9991234567');
  });
});
