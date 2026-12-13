import { Router, Response } from 'express';
import { authMiddleware, AuthRequest } from '../middleware/authMiddleware';
import { NotificationService } from '../services/notificationService';
import { NotificationQueueService } from '../services/notificationQueueService';
import { WeeklyResetService } from '../services/weeklyResetService';
import { ZomatoNotificationService } from '../services/zomatoNotificationService';
import { AiNotificationService, NotificationCopy } from '../services/aiNotificationService';
import { supabase } from '../supabaseClient';

const router = Router();

// POST /api/notifications/register-token
router.post('/register-token', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { token, deviceType } = req.body;

  if (!token) {
    res.status(400).json({ error: 'FCM token is required' });
    return;
  }

  try {
    await NotificationService.registerToken(userId, token, deviceType || 'android');
    res.json({ success: true, message: 'Device token registered successfully' });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to register device token' });
  }
});

// DELETE /api/notifications/unregister-token
router.delete('/unregister-token', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { token } = req.body;

  if (!token) {
    res.status(400).json({ error: 'FCM token is required' });
    return;
  }

  try {
    await NotificationService.unregisterToken(userId, token);
    res.json({ success: true, message: 'Device token unregistered successfully' });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to unregister device token' });
  }
});

// POST /api/notifications/notify-chore-logged — Broadcast to housemates when a user logs a chore
router.post('/notify-chore-logged', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { taskId, logId, taskName = 'a chore' } = req.body;

  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('house_id, username')
      .eq('id', userId)
      .single();

    if (!profile || !profile.house_id) {
      res.status(400).json({ error: 'User does not belong to a house' });
      return;
    }

    const copy = await AiNotificationService.generateEventNotification({
      type: 'chore_logged',
      houseId: profile.house_id,
      actorUserId: userId,
      actorUsername: profile.username,
      taskName,
    });

    const result = await NotificationService.sendToHouse(
      profile.house_id,
      {
        title: copy.title,
        body: copy.body,
        data: {
          type: 'task_pending_verification',
          logId: String(logId || ''),
          taskId: String(taskId || ''),
          aiGenerated: String(copy.aiGenerated),
        },
      },
      userId
    );

    res.json({ success: true, copy, result });
  } catch (err: any) {
    console.error('Failed to broadcast chore logged notification:', err);
    res.status(500).json({ error: err.message || 'Failed to broadcast chore notification' });
  }
});

// POST /api/notifications/notify-chore-approved — Notify worker when their chore is approved
router.post('/notify-chore-approved', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { logId, workerUserId, taskName = 'chore', award = 20 } = req.body;

  if (!workerUserId) {
    res.status(400).json({ error: 'workerUserId is required' });
    return;
  }

  try {
    const { data: approver } = await supabase
      .from('profiles')
      .select('username, house_id')
      .eq('id', userId)
      .single();

    const approverName = approver?.username || 'A roommate';

    const copy = await AiNotificationService.generateEventNotification({
      type: 'chore_approved',
      houseId: approver?.house_id,
      workerUserId,
      approverUsername: approverName,
      taskName,
      awardXp: Number(award) || 20,
    });

    const result = await NotificationService.sendToUser(workerUserId, {
      title: copy.title,
      body: copy.body,
      data: {
        type: 'task_approved',
        logId: String(logId || ''),
        aiGenerated: String(copy.aiGenerated),
      },
    });

    res.json({ success: true, copy, result });
  } catch (err: any) {
    console.error('Failed to notify worker of chore approval:', err);
    res.status(500).json({ error: err.message || 'Failed to send approval notification' });
  }
});

// POST /api/notifications/notify-leave-requested — Notify housemates when a roommate requests leave
router.post('/notify-leave-requested', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { logId, duration, reason } = req.body;

  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('house_id, username')
      .eq('id', userId)
      .single();

    if (!profile || !profile.house_id) {
      res.status(400).json({ error: 'User does not belong to a house' });
      return;
    }

    const durationText = duration ? `${duration} day(s)` : 'a few days';

    const copy = await AiNotificationService.generateEventNotification({
      type: 'leave_requested',
      houseId: profile.house_id,
      requesterUsername: profile.username,
      durationText,
      reason,
    });

    const result = await NotificationService.sendToHouse(
      profile.house_id,
      {
        title: copy.title,
        body: copy.body,
        data: {
          type: 'leave_requested',
          logId: String(logId || ''),
          aiGenerated: String(copy.aiGenerated),
        },
      },
      userId
    );

    res.json({ success: true, copy, result });
  } catch (err: any) {
    console.error('Failed to broadcast leave request notification:', err);
    res.status(500).json({ error: err.message || 'Failed to broadcast leave request' });
  }
});

// POST /api/notifications/notify-leave-approved — Notify requester when leave is approved / fully approved
router.post('/notify-leave-approved', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { logId, workerUserId, isFullyApproved, duration } = req.body;

  if (!workerUserId) {
    res.status(400).json({ error: 'workerUserId is required' });
    return;
  }

  try {
    const { data: approver } = await supabase
      .from('profiles')
      .select('username, house_id')
      .eq('id', userId)
      .single();

    const approverName = approver?.username || 'A roommate';

    const copy = await AiNotificationService.generateEventNotification({
      type: 'leave_approved',
      houseId: approver?.house_id,
      workerUserId,
      approverUsername: approverName,
      isFullyApproved: Boolean(isFullyApproved),
      duration,
    });

    const result = await NotificationService.sendToUser(workerUserId, {
      title: copy.title,
      body: copy.body,
      data: {
        type: 'leave_approved',
        logId: String(logId || ''),
        aiGenerated: String(copy.aiGenerated),
      },
    });

    res.json({ success: true, copy, result });
  } catch (err: any) {
    console.error('Failed to notify leave approval:', err);
    res.status(500).json({ error: err.message || 'Failed to send leave approval notification' });
  }
});

// POST /api/notifications/notify-complaint-raised — Notify housemates when an anonymous complaint is raised
router.post('/notify-complaint-raised', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { logId, accusedUsername, category, title } = req.body;

  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('house_id')
      .eq('id', userId)
      .single();

    if (!profile || !profile.house_id) {
      res.status(400).json({ error: 'User does not belong to a house' });
      return;
    }

    const copy = await AiNotificationService.generateEventNotification({
      type: 'complaint_raised',
      houseId: profile.house_id,
      accusedUsername: accusedUsername || 'a roommate',
      category: category || 'General',
      title: title || category || 'House check-in',
    });

    const result = await NotificationService.sendToHouse(
      profile.house_id,
      {
        title: copy.title,
        body: copy.body,
        data: {
          type: 'anonymous_complaint_raised',
          logId: String(logId || ''),
          aiGenerated: String(copy.aiGenerated),
        },
      },
      userId
    );

    res.json({ success: true, copy, result });
  } catch (err: any) {
    console.error('Failed to broadcast complaint raised notification:', err);
    res.status(500).json({ error: err.message || 'Failed to broadcast complaint' });
  }
});

// POST /api/notifications/notify-complaint-upheld — Notify house when complaint is upheld and streak penalty applied
router.post('/notify-complaint-upheld', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { logId, accusedUserId, accusedUsername, title, streakPenalty = 25 } = req.body;

  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('house_id')
      .eq('id', userId)
      .single();

    if (!profile || !profile.house_id) {
      res.status(400).json({ error: 'User does not belong to a house' });
      return;
    }

    const copy = await AiNotificationService.generateEventNotification({
      type: 'complaint_upheld',
      houseId: profile.house_id,
      accusedUsername: accusedUsername || 'roommate',
      title,
      streakPenalty: Number(streakPenalty) || 25,
    });

    const result = await NotificationService.sendToHouse(
      profile.house_id,
      {
        title: copy.title,
        body: copy.body,
        data: {
          type: 'complaint_upheld',
          logId: String(logId || ''),
          accusedUserId: String(accusedUserId || ''),
          aiGenerated: String(copy.aiGenerated),
        },
      }
    );

    res.json({ success: true, copy, result });
  } catch (err: any) {
    console.error('Failed to notify complaint upheld:', err);
    res.status(500).json({ error: err.message || 'Failed to send complaint upheld notification' });
  }
});

// POST /api/notifications/notify-marketplace-created — Notify housemates when a bounty task goes live
router.post('/notify-marketplace-created', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { taskId, title, bountyXp = 25 } = req.body;

  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('house_id, username')
      .eq('id', userId)
      .single();

    if (!profile || !profile.house_id) {
      res.status(400).json({ error: 'User does not belong to a house' });
      return;
    }

    const copy = await AiNotificationService.generateEventNotification({
      type: 'marketplace_created',
      houseId: profile.house_id,
      creatorUsername: profile.username,
      title,
      bountyXp: Number(bountyXp) || 25,
    });

    const result = await NotificationService.sendToHouse(
      profile.house_id,
      {
        title: copy.title,
        body: copy.body,
        data: {
          type: 'marketplace_created',
          taskId: String(taskId || ''),
          aiGenerated: String(copy.aiGenerated),
        },
      },
      userId
    );

    res.json({ success: true, copy, result });
  } catch (err: any) {
    console.error('Failed to broadcast marketplace creation notification:', err);
    res.status(500).json({ error: err.message || 'Failed to broadcast marketplace chore' });
  }
});

// POST /api/notifications/notify-marketplace-claimed — Notify bounty creator when claimed
router.post('/notify-marketplace-claimed', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { taskId, title, creatorId, bountyXp = 25 } = req.body;

  try {
    const { data: claimer } = await supabase
      .from('profiles')
      .select('username, house_id')
      .eq('id', userId)
      .single();

    const claimerName = claimer?.username || 'A roommate';
    let copy: NotificationCopy | null = null;

    // If creatorId is known and not the claimer, notify creator directly
    if (creatorId && creatorId !== userId) {
      copy = await AiNotificationService.generateEventNotification({
        type: 'marketplace_claimed',
        houseId: claimer?.house_id,
        claimerUsername: claimerName,
        creatorUserId: creatorId,
        title,
        bountyXp: Number(bountyXp) || 25,
      });

      await NotificationService.sendToUser(creatorId, {
        title: copy.title,
        body: copy.body,
        data: {
          type: 'marketplace_claimed',
          taskId: String(taskId || ''),
          aiGenerated: String(copy.aiGenerated),
        },
      });
    }

    res.json({ success: true, copy, message: 'Marketplace claim notification dispatched' });
  } catch (err: any) {
    console.error('Failed to notify marketplace claim:', err);
    res.status(500).json({ error: err.message || 'Failed to send claim notification' });
  }
});

// POST /api/notifications/zomato-nudge — Trigger a witty Zomato-style nudge
router.post('/zomato-nudge', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { houseOnly = true } = req.body;

  try {
    if (houseOnly) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('house_id')
        .eq('id', userId)
        .single();

      if (!profile?.house_id) {
        res.status(400).json({ error: 'User does not belong to a house' });
        return;
      }

      const result = await ZomatoNotificationService.sendNudgeToHouse(profile.house_id);
      res.json({ success: true, result });
    } else {
      const result = await ZomatoNotificationService.broadcastRandomNudgeToAll();
      res.json({ success: true, result });
    }
  } catch (err: any) {
    console.error('Failed to send Zomato-style nudge:', err);
    res.status(500).json({ error: err.message || 'Failed to dispatch Zomato nudge' });
  }
});

// POST /api/notifications/test — Send a test notification (uses AI personalization when title/body omitted)
router.post('/test', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { title, body, useAi = true } = req.body;

  try {
    let finalTitle = title;
    let finalBody = body;
    let aiGenerated = false;

    if (!finalTitle && !finalBody && useAi) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('house_id')
        .eq('id', userId)
        .maybeSingle();

      if (profile?.house_id) {
        const nudges = await AiNotificationService.generatePersonalizedHouseNudges({
          houseId: profile.house_id,
          slotName: 'Test AI Nudge',
        });
        const mine = nudges.find((n) => n.userId === userId) || nudges[0];
        if (mine) {
          finalTitle = mine.title;
          finalBody = mine.body;
          aiGenerated = mine.aiGenerated;
        }
      }
    }

    finalTitle = finalTitle || 'RoomieDo Test Notification';
    finalBody = finalBody || 'Firebase notifications are working perfectly!';

    const result = await NotificationService.sendToUser(userId, {
      title: finalTitle,
      body: finalBody,
      data: {
        type: 'test',
        aiGenerated: String(aiGenerated),
        timestamp: new Date().toISOString(),
      },
    });
    res.json({
      success: true,
      aiConfigured: AiNotificationService.isConfigured(),
      aiGenerated,
      notification: { title: finalTitle, body: finalBody },
      result,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to send test notification' });
  }
});

// POST /api/notifications/ai-preview — Preview personalized AI nudges for every member in the user's house
router.post('/ai-preview', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { slotName = 'Preview Check-In', sendToSelf = false } = req.body || {};

  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('house_id')
      .eq('id', userId)
      .maybeSingle();

    if (!profile?.house_id) {
      res.status(400).json({ error: 'User does not belong to a house' });
      return;
    }

    const nudges = await AiNotificationService.generatePersonalizedHouseNudges({
      houseId: profile.house_id,
      slotName,
    });

    let pushResult: { successCount: number; failureCount: number } | null = null;
    if (sendToSelf) {
      const myNudge = nudges.find((n) => n.userId === userId) || nudges[0];
      if (myNudge) {
        pushResult = await NotificationService.sendToUser(userId, {
          title: myNudge.title,
          body: myNudge.body,
          data: {
            type: 'zomato_nudge',
            aiGenerated: String(myNudge.aiGenerated),
          },
        });
      }
    }

    res.json({
      success: true,
      aiConfigured: AiNotificationService.isConfigured(),
      nudges,
      pushResult,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message || 'Failed to preview AI notifications' });
  }
});

// GET /api/notifications/catchup — Flushes queued notifications & performs Sunday + daily nudge catch-up
router.get('/catchup', async (req, res: Response): Promise<void> => {
  try {
    const queueResult = await NotificationQueueService.flushQueue();

    let weeklyRan = false;
    // STRICT CHECK: Weekly reset ONLY runs on Sunday (IST). Never on Monday or other days.
    if (WeeklyResetService.isSundayIST()) {
      await WeeklyResetService.checkAndRunAllPendingWeeklyResets();
      weeklyRan = true;
    }

    // Try to identify the active user who just opened the app (to exclude them from receiving "open app" nudges)
    let activeUserId: string | undefined;
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      const jwtToken = authHeader.split(' ')[1];
      try {
        const { data: authData } = await supabase.auth.getUser(jwtToken);
        activeUserId = authData?.user?.id;
      } catch {}
    }

    // Daily promotional nudge catch-up: delivers missed nudges, excluding active user
    const nudgeResult = await ZomatoNotificationService.checkAndRunPendingDailyNudge(activeUserId);

    // Ensure any newly enqueued Sunday or Zomato notifications are flushed before responding
    const postFlush = await NotificationQueueService.flushQueue();
    const combinedQueue = {
      processed: queueResult.processed + postFlush.processed,
      sent: queueResult.sent + postFlush.sent,
      failed: queueResult.failed + postFlush.failed,
    };

    res.json({
      success: true,
      message: 'Catch-up executed successfully',
      queue: combinedQueue,
      weeklyResetChecked: weeklyRan,
      nudgeChecked: nudgeResult,
    });
  } catch (err: any) {
    console.error('Catch-up error:', err);
    res.status(500).json({ error: err.message || 'Failed to execute catch-up' });
  }
});

// POST /api/notifications/sunday-reset — Trigger Sunday calculation (immediate / test)
router.post('/sunday-reset', authMiddleware, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.userId!;
  const { houseId: targetHouseId, force = true } = req.body;

  try {
    let houseId = targetHouseId;
    if (!houseId) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('house_id')
        .eq('id', userId)
        .single();
      houseId = profile?.house_id;
    }

    if (!houseId) {
      res.status(400).json({ error: 'houseId could not be determined' });
      return;
    }

    const result = await WeeklyResetService.runWeeklyResetForHouse(houseId, force);
    await NotificationQueueService.flushQueue();

    res.json({
      success: true,
      result,
      message: `Sunday reset completed for house: ${houseId}`,
    });
  } catch (err: any) {
    console.error('Failed to run Sunday reset:', err);
    res.status(500).json({ error: err.message || 'Failed to run Sunday reset' });
  }
});

export default router;
