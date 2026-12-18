import assert from 'node:assert/strict';
import { createDecipheriv } from 'node:crypto';
import { test } from 'node:test';
import { createSelectionTranslator } from './translation.ts';
import { createRuntimeConfig } from './settings.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WEB_TRANSLATORS } from '../../shared/protocol.ts';
import { translationLookup } from '../../shared/translation-web.ts';

test('selection translation respects UTF-8 segment limits, direction, cache and quota', async () => {
  const queries: URL[] = [];
  const translate = createSelectionTranslator(async input => {
    const url = new URL(String(input));
    queries.push(url);
    assert.ok(Buffer.byteLength(url.searchParams.get('q')!) <= 500);
    return Response.json({ responseStatus: 200, responseData: { translatedText: 'OK' } });
  });
  const signal = new AbortController().signal;
  const config = { provider: 'mymemory', key: '' } as const;
  const text = '阅读这段论文。'.repeat(60);
  await translate(text, signal, config);
  const count = queries.length;
  assert.ok(count > 1);
  assert.equal(queries.map(q => q.searchParams.get('q')).join(''), text);
  assert.ok(queries.every(q => q.searchParams.get('langpair') === 'zh-CN|en'));
  await translate(text, signal, config);
  assert.equal(queries.length, count);
  await translate('Reading a paper', signal, config);
  assert.equal(queries.at(-1)?.searchParams.get('langpair'), 'en|zh-CN');
  const limited = createSelectionTranslator(async () => Response.json({ quotaFinished: true }));
  await assert.rejects(limited(text, signal, config), /额度/);
});

test('translation keys stay with their service and only status is returned to the desktop', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-translation-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  let runtime = createRuntimeConfig({dataDir:dir});
  assert.equal(runtime.view().translator,'bing');
  assert.equal(runtime.translation.provider,'bing');
  for (const translator of WEB_TRANSLATORS) {
    runtime.update({translator});
    assert.equal(runtime.translation.provider, translator);
    assert.equal(runtime.translation.key, '');
  }
  runtime.update({translator:'microsoft',translatorKey:'azure-test-secret',microsoftRegion:'eastasia'});
  assert.throws(()=>runtime.update({translator:'google'}));
  runtime.update({translator:'google',translatorKey:'google-test-secret'});
  runtime = createRuntimeConfig({dataDir:dir});
  assert.equal(runtime.translation.key,'google-test-secret');
  runtime.update({translator:'microsoft'});
  assert.equal(runtime.translation.key,'azure-test-secret');
  assert.equal(JSON.stringify(runtime.view()).includes('test-secret'),false);
});

test('each selection provider uses its own endpoint, credentials, response and cache', async () => {
  const hosts: string[] = [];
  const translate = createSelectionTranslator(async (url,init) => {
    const host = new URL(String(url)).host;
    hosts.push(host);
    const h = new Headers(init?.headers);
    assert.equal(init?.redirect,'error');
    if (host.includes('googleapis')) {
      assert.equal(h.get('X-Goog-Api-Key'),'key'); return Response.json({data:{translations:[{translatedText:host}]}});
    }
    if (host.includes('deepl')) {
      assert.equal(h.get('Authorization'),'DeepL-Auth-Key key:fx'); return Response.json({translations:[{text:host}]});
    }
    if (host.includes('microsoft')) {
      assert.equal(h.get('Ocp-Apim-Subscription-Region'),'eastasia'); return Response.json([{translations:[{text:host}]}]);
    }
    assert.match(h.get('Authorization')!,/^TC3-HMAC-SHA256 Credential=test-id\//);
    assert.equal(h.get('X-TC-Action'),'TextTranslate');
    return Response.json({Response:{TargetText:host}});
  });
  for (const provider of ['microsoft','google','deepl','tencent'] as const) {
    const config = {provider, key:provider==='deepl'?'key:fx':'key',region:'eastasia',secretId:'test-id'};
    assert.deepEqual(await translate('One paper',new AbortController().signal,config),{translation: hosts.at(-1)});
  }
  assert.equal(new Set(hosts).size,4);
});

test('keyless web providers read their own translations and retain paragraph order', async () => {
  const responses = {
    'google-web': [[['第一段'], ['第二段']]],
    bing: [{translations:[{text:'必应译文'}]}],
    youdao: {errorCode:'0', translation:['第一段','第二段']},
    volcengine: {base_resp:{status_code:0},translation:'火山译文'},
    transmart: {auto_translation:['腾讯译文']},
    haici: '<ul class="dict-basic-ul"><li><strong>海词释义</strong></li></ul>',
    iciba: '<script id="__NEXT_DATA__">' + JSON.stringify({props:{pageProps:{initialReduxState:{word:{wordInfo:{baesInfo:{translate_result:'爱词霸译文'}}}}}}}) + '</script>',
  };
  const expected = ['第一段第二段','必应译文','第一段\n第二段','火山译文','腾讯译文','海词释义','爱词霸译文'];
  for (const [i, provider] of (Object.keys(responses) as Array<keyof typeof responses>).entries()) {
    let count = 0;
    const translate = createSelectionTranslator(async (_input, init) => {
      count++;
      assert.equal(new Headers(init?.headers).has('Authorization'),false);
      const value = responses[provider];
      return typeof value === 'string' ? new Response(value) : Response.json(value);
    });
    const config = {provider,key:''};
    const signal = new AbortController().signal;
    for (let n=0; n<2; n++) assert.deepEqual(await translate('reading',signal,config),{translation:expected[i]});
    assert.equal(count,1);
  }
});

test('a blocked provider offers its own lookup without caching the failure or sending text elsewhere', async () => {
  let requests = 0;
  const translate = createSelectionTranslator(async () => { requests++; return new Response(null,{status:429}); });
  for (const provider of WEB_TRANSLATORS) {
    const before = requests;
    for (let i=0; i<2; i++) assert.deepEqual(await translate('what & why?', new AbortController().signal, {provider,key:''}), {lookup:provider,reason:'limited'});
    assert.equal(requests - before, 2);
    const lookup = translationLookup(provider, 'what & why?', false);
    assert.ok(lookup.url.startsWith('https://'));
    if (!lookup.copy) assert.ok(decodeURIComponent(lookup.url).includes('what & why?'));
  }
});

test('CNKI uses a guest session and hands interactive verification back to the website', async () => {
  let verification = true;
  const translate = createSelectionTranslator(async (input, init) => {
    if (String(input).endsWith('/getToken')) return Response.json({code:200,data:'guest-session'});
    assert.equal(new Headers(init?.headers).get('Token'),'guest-session');
    const decoder = createDecipheriv('aes-128-ecb', Buffer.from('4e87183cfd3a45fe'), null);
    const ciphertext = Buffer.from(JSON.parse(String(init?.body)).words, 'base64url');
    assert.equal(Buffer.concat([decoder.update(ciphertext),decoder.final()]).toString('utf8'), 'reading');
    return Response.json({code:200,data:{isInputVerificationCode:verification,mResult:'<b>译文</b>'}});
  });
  const request = () => translate('reading',new AbortController().signal,{provider:'cnki',key:''});
  assert.deepEqual(await request(),{lookup:'cnki',reason:'verification'});
  verification = false;
  assert.deepEqual(await request(),{translation:'译文'});
});

test('Google sends each distinct selection in the body, including long Chinese passages', async () => {
  const submitted: string[] = [];
  const translate = createSelectionTranslator(async (url, init) => {
    assert.equal(init?.method,'POST');
    assert.equal(new URL(String(url)).searchParams.has('q'),false);
    submitted.push((init?.body as URLSearchParams).get('q')!);
    return Response.json([[[String(submitted.length)]]]);
  });
  const selections = ['First selection.','An entirely different selection.','阅读与写作。'.repeat(450)];
  for (const [i,text] of selections.entries()) {
    assert.deepEqual(await translate(text,new AbortController().signal,{provider:'google-web',key:''}),{translation:String(i+1)});
  }
  assert.deepEqual(submitted,selections);
});

test('Youdao splits long selections, preserves paragraph breaks, and recovers from a temporary upstream failure', async () => {
  const submitted: string[] = [];
  let temporaryFailure = true;
  const translate = createSelectionTranslator(async (_url, init) => {
    const part = (init?.body as URLSearchParams).get('q')!;
    assert.ok(part.length <= 1000);
    assert.ok(part.isWellFormed());
    if (submitted.length === 1 && temporaryFailure) { temporaryFailure = false; return new Response(null,{status:503}); }
    submitted.push(part);
    return Response.json({errorCode:'0',translation:[part]});
  });
  const text = '甲'.repeat(995) + '。\n\n' + '乙'.repeat(999) + '🔬' + '丙'.repeat(350);
  const result = await translate(text,new AbortController().signal,{provider:'youdao',key:''});
  assert.equal(temporaryFailure,false);
  assert.equal(submitted.join(''), text.replaceAll('\n',''));
  assert.ok('translation' in result && result.translation.includes('。\n\n乙'));
});

test('cancelling a transient lookup prevents an obsolete selection from being retried', async () => {
  const controller = new AbortController();
  let requests = 0;
  const translate = createSelectionTranslator(async () => { requests++; controller.abort(); throw new TypeError('connection reset'); });
  await assert.rejects(translate('obsolete', controller.signal, {provider:'bing',key:''}));
  assert.equal(requests,1);
});

test('Youdao reports application-level rate limits even when HTTP succeeds', async () => {
  for (const errorCode of ['411','412']) {
    const translate = createSelectionTranslator(async () => Response.json({errorCode}));
    assert.deepEqual(await translate('Reading',new AbortController().signal,{provider:'youdao',key:''}), {lookup:'youdao',reason:'limited'});
  }
});

test('retrying a long selection reuses successfully translated portions and never returns a partial translation', async () => {
  const submitted: string[] = [];
  const ending = '下一段的研究问题仍有待讨论。';
  let fail = true;
  const translate = createSelectionTranslator(async (_input, init) => {
    const text = (init?.body as URLSearchParams).get('q')!;
    submitted.push(text);
    if (text === ending && fail) { fail = false; return Response.json({errorCode:302}); }
    return Response.json({errorCode:0,translation:[text === ending ? 'Next.' : 'First.']});
  });
  const paragraph = '研'.repeat(990) + '。';
  const read = () => translate(paragraph + '\n\n' + ending,new AbortController().signal,{provider:'youdao',key:''});
  assert.deepEqual(await read(), {lookup:'youdao',reason:'unavailable'});
  assert.deepEqual(await read(), {translation:'First.\n\nNext.'});
  assert.deepEqual(submitted,[paragraph,ending,ending]);
});
