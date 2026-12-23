import test from 'node:test';
import assert from 'node:assert/strict';
import { programming, curriculumFor } from '../lib/curriculum';
import { planFor, topicStatus } from '../lib/plan';

const topics=programming.map((t,i)=>({id:i+1,goalId:1,slug:t.slug,title:t.title,level:t.level,prereq:t.prereq}));
test('демо-курс содержит 15 связанных тем и корректные зависимости',()=>{
  assert.equal(topics.length,15);
  for(const topic of topics) for(const slug of topic.prereq) assert.ok(topics.some(t=>t.slug===slug),`${topic.slug}: ${slug}`);
  const plan=planFor(1,topics,[],[]);
  for(const topic of plan.ordered) for(const slug of topic.prereq) assert.ok(plan.ordered.findIndex(t=>t.slug===slug)<plan.ordered.indexOf(topic));
  assert.equal(plan.recommended?.slug,'variables');
});
test('неверный ответ с высокой уверенностью отмечает пробел',()=>{
  const attempt={topicId:1,kind:'diagnostic',correct:0,confidence:5,createdAt:new Date().toISOString()};
  const status=topicStatus(topics[0],[attempt],[]);
  assert.equal(status.weak,true);
  assert.ok(status.score<55);
});
test('успешная сессия обновляет прогресс и следующую рекомендацию',()=>{
  const session={topicId:1,practiceCorrect:1,createdAt:new Date().toISOString()};
  const plan=planFor(1,topics,[],[session]);
  assert.equal(plan.progress,7);
  assert.equal(plan.recommended?.slug,'types');
});
test('устаревшая тема возвращается в повторение',()=>{
  const session={topicId:1,practiceCorrect:1,createdAt:new Date(Date.now()-8*86400000).toISOString()};
  const plan=planFor(1,topics,[],[session]);
  assert.equal(plan.reviews[0]?.slug,'variables');
  assert.equal(plan.progress,0);
});
test('новая диагностика пересчитывает освоенную тему',()=>{
  const session={topicId:1,practiceCorrect:1,createdAt:new Date(Date.now()-10000).toISOString()};
  const attempt={topicId:1,kind:'diagnostic',correct:0,confidence:5,createdAt:new Date().toISOString()};
  const plan=planFor(1,topics,[attempt],[session]);
  assert.equal(plan.progress,0);
  assert.equal(plan.recommended?.slug,'variables');
  assert.equal(plan.status.get('variables')?.weak,true);
});
test('для нового предмета создаётся полный базовый маршрут',()=>{
  const general=curriculumFor('География');
  assert.equal(general.length,8);
  assert.equal(general[1].prereq[0],general[0].slug);
});
test('открытый ответ до самооценки не считается ошибкой',()=>{
  const session={topicId:1,practiceCorrect:-1,createdAt:new Date().toISOString()};
  const status=topicStatus(topics[0],[],[session]);
  assert.equal(status.weak,false);
  assert.equal(status.learned,false);
});
