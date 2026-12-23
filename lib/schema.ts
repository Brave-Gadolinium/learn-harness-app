import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const goals = sqliteTable('goals', {
  id: integer('id').primaryKey({autoIncrement:true}), subject:text('subject').notNull(), outcome:text('outcome').notNull(), level:text('level').notNull(), hours:integer('hours').notNull(), deadline:text('deadline'), createdAt:text('created_at').notNull(),
});
export const topics = sqliteTable('topics', {
  id: integer('id').primaryKey({autoIncrement:true}), goalId:integer('goal_id').notNull().references(()=>goals.id), slug:text('slug').notNull(), title:text('title').notNull(), level:integer('level').notNull(), prereq:text('prereq').notNull(), explanation:text('explanation').notNull(), example:text('example').notNull(), question:text('question').notNull(), choices:text('choices').notNull(), correct:integer('correct').notNull(), practice:text('practice').notNull(), practiceAnswer:text('practice_answer').notNull(), hint:text('hint').notNull(),
});
export const attempts = sqliteTable('attempts', {
  id:integer('id').primaryKey({autoIncrement:true}),goalId:integer('goal_id').notNull().references(()=>goals.id),topicId:integer('topic_id').notNull().references(()=>topics.id),kind:text('kind').notNull(),answer:text('answer').notNull(),confidence:integer('confidence').notNull(),correct:integer('correct').notNull(),createdAt:text('created_at').notNull(),
});
export const sessions = sqliteTable('sessions', {
  id:integer('id').primaryKey({autoIncrement:true}),goalId:integer('goal_id').notNull().references(()=>goals.id),topicId:integer('topic_id').notNull().references(()=>topics.id),practiceAnswer:text('practice_answer').notNull(),practiceCorrect:integer('practice_correct').notNull(),createdAt:text('created_at').notNull(),
});
