const express = require('express');
const router  = express.Router();
const admin   = require('firebase-admin');
const User    = require('../models/User');
const requireAuth = require('../middleware/requireAuth');

// POST /api/push/subscribe — enregistre le token FCM de l'utilisateur connecté
router.post('/subscribe', requireAuth, async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'token requis' });

  const user = await User.findById(req.user._id);

  // Supprimer les anciens tokens identiques, puis ajouter le nouveau
  user.fcmTokens = user.fcmTokens.filter(t => t.token !== token);
  user.fcmTokens.push({ token, updatedAt: new Date() });

  // Garder au max 5 tokens par user (multi-device)
  if (user.fcmTokens.length > 5) {
    user.fcmTokens = user.fcmTokens.slice(-5);
  }

  user.updatedAt = new Date();
  await user.save();

  res.json({ ok: true });
});

// DELETE /api/push/subscribe — supprime le token FCM (désactivation notifs)
router.delete('/subscribe', requireAuth, async (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(400).json({ error: 'token requis' });

  await User.findByIdAndUpdate(req.user._id, {
    $pull: { fcmTokens: { token } },
    updatedAt: new Date(),
  });

  res.json({ ok: true });
});

// POST /api/push/send — envoie une notif push à tous les utilisateurs (superadmin uniquement)
router.post('/send', requireAuth, async (req, res) => {
  if (req.user.role !== 'superadmin') {
    return res.status(403).json({ error: 'Accès réservé aux administrateurs' });
  }

  const { title, body, url } = req.body;
  if (!title || !body) return res.status(400).json({ error: 'title et body requis' });

  const users = await User.find({ 'fcmTokens.0': { $exists: true } });
  const tokens = users.flatMap(u => u.fcmTokens.map(t => t.token));

  if (tokens.length === 0) {
    return res.json({ sent: 0, failed: 0 });
  }

  // Envoyer par lots de 500 (limite FCM)
  const BATCH = 500;
  let sent = 0;
  let failed = 0;
  const invalidTokens = [];

  for (let i = 0; i < tokens.length; i += BATCH) {
    const batch = tokens.slice(i, i + BATCH);
    const message = {
      notification: { title, body },
      webpush: {
        notification: {
          title,
          body,
          icon: '/icons/icon-192.png',
          badge: '/icons/icon-192.png',
          ...(url ? { data: { url } } : {}),
        },
        fcmOptions: url ? { link: url } : undefined,
      },
      tokens: batch,
    };

    try {
      const response = await admin.messaging().sendEachForMulticast(message);
      sent += response.successCount;
      failed += response.failureCount;

      response.responses.forEach((r, idx) => {
        if (!r.success && r.error?.code === 'messaging/registration-token-not-registered') {
          invalidTokens.push(batch[idx]);
        }
      });
    } catch (err) {
      failed += batch.length;
    }
  }

  // Nettoyer les tokens invalides
  if (invalidTokens.length > 0) {
    await User.updateMany(
      { 'fcmTokens.token': { $in: invalidTokens } },
      { $pull: { fcmTokens: { token: { $in: invalidTokens } } } }
    );
  }

  res.json({ sent, failed, total: tokens.length });
});

module.exports = router;
