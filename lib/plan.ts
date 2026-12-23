export type Topic = {id:number;goalId:number;slug:string;title:string;level:number;prereq:string[]};
export type Attempt = {topicId:number;kind:string;correct:number;confidence:number;createdAt:string};
export type Session = {topicId:number;practiceCorrect:number;createdAt:string};

export function topicStatus(topic:Topic, attempts:Attempt[], sessions:Session[], now=new Date()) {
  const a=attempts.filter(x=>x.topicId===topic.id).at(-1);
  const s=sessions.filter(x=>x.topicId===topic.id).at(-1);
  const recentAttempt=!!a && (!s || new Date(a.createdAt).getTime()>new Date(s.createdAt).getTime());
  const score=recentAttempt ? (a!.correct ? Math.min(85,55+a!.confidence*6):Math.max(10,30-a!.confidence*3)) : s ? (s.practiceCorrect===1 ? 100:s.practiceCorrect===0?35:45) : 0;
  const review=!!s && (s.practiceCorrect===0 || now.getTime()-new Date(s.createdAt).getTime()>7*86400000);
  return {score,review,learned:!!s && s.practiceCorrect===1 && !review && (!recentAttempt || a!.correct===1),weak:recentAttempt ? a!.correct===0 || a!.confidence<=2 : !!s && s.practiceCorrect===0};
}
export function planFor<T extends Topic>(goalId:number, topics:T[], attempts:Attempt[], sessions:Session[], now=new Date()) {
  const list=topics.filter(t=>t.goalId===goalId);
  const status=new Map(list.map(t=>[t.slug,topicStatus(t,attempts,sessions,now)]));
  const bySlug=new Map(list.map(t=>[t.slug,t]));
  const ordered:T[]=[];
  const seen=new Set<string>();
  function visit(t:T) {if(seen.has(t.slug))return;seen.add(t.slug);for(const slug of t.prereq){const p=bySlug.get(slug);if(p)visit(p);}ordered.push(t);}
  list.forEach(visit);
  const pending=ordered.filter(t=>!status.get(t.slug)?.learned);
  const recommended=pending.find(t=>t.prereq.every(slug=>status.get(slug)?.score && status.get(slug)!.score>=55)) ?? pending[0];
  const reviews=ordered.filter(t=>status.get(t.slug)?.review);
  return {ordered,recommended,reviews,progress:Math.round(100*list.filter(t=>status.get(t.slug)?.learned).length/Math.max(1,list.length)),status};
}
