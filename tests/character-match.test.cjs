const {test}=require('node:test');
const assert=require('node:assert/strict');
const {buildCharacterDirectory}=require('../electron/character-match.cjs');

test('character aliases do not recursively expand when a character has a kinship suffix',()=>{
  const project={analysis:{sourceIndex:{overview:[
    '1. **小环**：王家女儿。',
    '2. **王老凿**：小环的父亲。',
    '3. **八婶娘（八婶/八奶奶）**：周恩来的婶娘。',
  ].join('\n')}}};

  const directory=buildCharacterDirectory(project);
  const auntId=directory.aliasToId.get('八婶娘');
  const girlId=directory.aliasToId.get('小环');
  const fatherId=directory.aliasToId.get('王老凿');

  assert.ok(directory.aliasToId.size<30);
  assert.equal(auntId,directory.aliasToId.get('八婶'));
  assert.equal(auntId,directory.aliasToId.get('八奶奶'));
  assert.notEqual(fatherId,girlId);
  assert.equal(fatherId,directory.aliasToId.get('小环她爹'));
});
