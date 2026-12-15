import type { ScheduledTaskItem } from '../shared/types.ts';

const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

// Settings supplies human-readable local times; persisted tasks also use
// daily:HH:MM and weekly:day:HH:MM. Calendar repeats must survive DST.
export function resolveSchedule(value: string, now = new Date(), anchor?: string) {
  const nowMs = now?.getTime();
  if (typeof value !== 'string' || nowMs === undefined || !Number.isFinite(nowMs)) return null;
  const input = value.trim().toLowerCase();
  const interval = /^(?:every\s+(\d+)\s+(minutes?|hours?)|interval:(\d+)m)$/.exec(input);
  if (interval) {
    const minutes = Number(interval[1] ?? interval[3]) * (interval[2]?.startsWith('hour') ? 60 : 1);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 525600) return null;
    const period = minutes * 60000;
    const start = anchor ? Date.parse(anchor) : now.getTime();
    if (!Number.isFinite(start)) return null;
    const periods = Math.max(0, Math.floor((now.getTime() - start) / period) + 1);
    return {
      cronOrInterval: `interval:${minutes}m`,
      scheduleDescribe: `Every ${minutes} minute${minutes === 1 ? '' : 's'}`,
      nextRunAt: new Date(start + periods * period).toISOString(),
    };
  }

  const clock = /^(?:daily:|weekly:([a-z]+):|daily at |every ([a-z]+) at )(\d{1,2}):(\d{2})\s*(am|pm)?$/.exec(input);
  if (!clock) return null;
  const day = clock[1] || clock[2];
  const weekday = day && day !== 'day' ? days.findIndex((d) => d === day || d.slice(0, 3) === day) : null;
  if (weekday === -1) return null;
  let hour = Number(clock[3]);
  const minute = Number(clock[4]);
  if (minute > 59 || hour > 23 || (clock[5] && (hour < 1 || hour > 12))) return null;
  if (clock[5]) hour = hour % 12 + (clock[5] === 'pm' ? 12 : 0);
  const time = `${String(hour).padStart(2, '0')}:${clock[4]}`;
  const next = new Date(now);
  if (weekday !== null) next.setDate(next.getDate() + (weekday - now.getDay() + 7) % 7);
  next.setHours(hour, minute, 0, 0);
  if (next <= now) {
    next.setDate(next.getDate() + (weekday === null ? 1 : 7));
    next.setHours(hour, minute, 0, 0);
  }
  return {
    cronOrInterval: weekday === null ? `daily:${time}` : `weekly:${days[weekday].slice(0, 3)}:${time}`,
    scheduleDescribe: `Every ${weekday === null ? 'day' : days[weekday]} at ${time}`,
    nextRunAt: next.toISOString(),
  };
}

export function scheduledTaskInput(body: Partial<ScheduledTaskItem>, current?: ScheduledTaskItem) {
  const name = body.name ?? current?.name;
  const prompt = body.prompt ?? current?.prompt;
  const enabled = body.enabled ?? current?.enabled ?? true;
  if (typeof name !== 'string' || !name.trim() || typeof prompt !== 'string' || !prompt.trim() ||
      typeof enabled !== 'boolean') return null;
  const fields = { name: name.trim(), prompt: prompt.trim(), enabled };
  if (current && body.cronOrInterval === undefined && body.scheduleDescribe === undefined &&
      (!enabled || current.enabled)) return { ...current, ...fields };

  const rule = body.cronOrInterval ?? body.scheduleDescribe ?? current?.cronOrInterval ?? 'daily:09:00';
  const schedule = typeof rule === 'string' && resolveSchedule(rule);
  if (!schedule) return null;
  if (body.scheduleDescribe !== undefined && (typeof body.scheduleDescribe !== 'string' ||
      resolveSchedule(body.scheduleDescribe)?.cronOrInterval !== schedule.cronOrInterval)) return null;
  return { ...current, ...fields, ...schedule, scheduleDescribe: body.scheduleDescribe?.trim() || schedule.scheduleDescribe };
}

// Earlier versions saved every Settings entry as daily:09:00 and used
// creation time + 24h as its first run. Only repair recognized schedules,
// retaining paused state, history and already aligned (including overdue) slots.
export function repairSchedule(task: ScheduledTaskItem, now = new Date()): ScheduledTaskItem {
  const described = resolveSchedule(task.scheduleDescribe, now);
  const parsed = task.cronOrInterval === 'daily:09:00' && described
    ? described : resolveSchedule(task.cronOrInterval, now);
  if (!parsed) return task;
  if (parsed.cronOrInterval === task.cronOrInterval) {
    if (parsed.cronOrInterval.startsWith('interval:')) return task;
    const due = Date.parse(task.nextRunAt);
    if (Number.isFinite(due) &&
        resolveSchedule(task.cronOrInterval, new Date(due - 1))?.nextRunAt === task.nextRunAt) return task;
  }
  return { ...task, cronOrInterval: parsed.cronOrInterval, nextRunAt: parsed.nextRunAt };
}
