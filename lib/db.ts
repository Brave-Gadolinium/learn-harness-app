import 'server-only';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { and, eq } from 'drizzle-orm';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { curriculumFor } from './curriculum';
import { goals, topics, attempts, sessions } from './schema';

const dir = join(process.cwd(),'data');
mkdirSync(dir,{recursive:true});
const sqlite = new Database(join(dir,'navigator.sqlite'));
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('foreign_keys = ON');
sqlite.exec(`CREATE TABLE IF NOT EXISTS goals (id INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, outcome TEXT NOT NULL, level TEXT NOT NULL, hours INTEGER NOT NULL, deadline TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS topics (id INTEGER PRIMARY KEY AUTOINCREMENT, goal_id INTEGER NOT NULL REFERENCES goals(id), slug TEXT NOT NULL, title TEXT NOT NULL, level INTEGER NOT NULL, prereq TEXT NOT NULL, explanation TEXT NOT NULL, example TEXT NOT NULL, question TEXT NOT NULL, choices TEXT NOT NULL, correct INTEGER NOT NULL, practice TEXT NOT NULL, practice_answer TEXT NOT NULL, hint TEXT NOT NULL, UNIQUE(goal_id,slug));
CREATE TABLE IF NOT EXISTS attempts (id INTEGER PRIMARY KEY AUTOINCREMENT, goal_id INTEGER NOT NULL REFERENCES goals(id), topic_id INTEGER NOT NULL REFERENCES topics(id), kind TEXT NOT NULL, answer TEXT NOT NULL, confidence INTEGER NOT NULL, correct INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, goal_id INTEGER NOT NULL REFERENCES goals(id), topic_id INTEGER NOT NULL REFERENCES topics(id), practice_answer TEXT NOT NULL, practice_correct INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS attempts_topic_time ON attempts(topic_id,created_at);
CREATE INDEX IF NOT EXISTS sessions_topic_time ON sessions(topic_id,created_at);`);
export const db = drizzle(sqlite,{schema:{goals,topics,attempts,sessions}});

export function createGoal(input:{subject:string;outcome:string;level:string;hours:number;deadline?:string|null}) {
  return sqlite.transaction(()=>{
    const [goal] = db.insert(goals).values({...input,deadline:input.deadline||null,createdAt:new Date().toISOString()}).returning().all();
    for (const topic of curriculumFor(input.subject)) db.insert(topics).values({...topic,goalId:goal.id,prereq:JSON.stringify(topic.prereq),choices:JSON.stringify(topic.choices)}).run();
    return goal;
  })();
}
if (db.select().from(goals).all().length===0) createGoal({subject:'Основы программирования',outcome:'Уверенно писать небольшие программы',level:'Начинающий',hours:4});

export function snapshot() {
  return {goals:db.select().from(goals).all(),topics:db.select().from(topics).all().map(t=>({...t,prereq:JSON.parse(t.prereq) as string[],choices:JSON.parse(t.choices) as string[]})),attempts:db.select().from(attempts).all(),sessions:db.select().from(sessions).all()};
}
export function findTopic(id:number) { return db.select().from(topics).where(eq(topics.id,id)).get(); }
export function saveAttempt(data:{goalId:number;topicId:number;kind:string;answer:string;confidence:number;correct:boolean}) { return db.insert(attempts).values({...data,correct:data.correct?1:0,createdAt:new Date().toISOString()}).returning().get(); }
export function saveSession(data:{goalId:number;topicId:number;practiceAnswer:string;practiceCorrect:boolean|null}) { return db.insert(sessions).values({...data,practiceCorrect:data.practiceCorrect===null?-1:data.practiceCorrect?1:0,createdAt:new Date().toISOString()}).returning().get(); }
export function assessSession(id:number,understood:boolean) {return db.update(sessions).set({practiceCorrect:understood?1:0}).where(and(eq(sessions.id,id),eq(sessions.practiceCorrect,-1))).returning().get();}
