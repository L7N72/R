const {
  Client,
  GatewayIntentBits,
  PermissionFlagsBits,
  ChannelType,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  Events,
  MessageFlags,
} = require('discord.js');

const TOKEN =
  process.env.DISCORD_TOKEN ||
  'MTU4NzE3Mzc0MTA2MDY4OTk5NA.GML6UY.za2h3Zl70HQ7ct13TeXLxVzlPW2c_tx5Gw6dFc';
const CLIENT_ID = process.env.CLIENT_ID || '1587173741060689994';
const OWNER_ID = process.env.OWNER_ID || '';
const PREFIX = '!';

const DELETE_CONCURRENCY = 4;
const BATCH_DELAY_MS = 250;
const CREATE_DELAY_MS = 420;
const MAX_WAIT_ATTEMPTS_PER_ROLE = 25;

// منع البوت من الانطفاء المفاجئ عند أخطاء الشبكة أو الـ API
process.on('unhandledRejection', (err) => {
  console.error('🔥 [unhandledRejection]:', err);
});

process.on('uncaughtException', (err) => {
  console.error('🔥 [uncaughtException]:', err);
});

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

const makeBar = (percent) => {
  const safe = Math.max(0, Math.min(100, percent));
  const filled = Math.round(safe / 10);
  return '🟩'.repeat(filled) + '⬜'.repeat(10 - filled);
};

async function safeEdit(interaction, payload) {
  try {
    return await interaction.editReply(payload);
  } catch (err) {
    console.warn('⚠️ تعذر تحديث رسالة التقدم (قد يكون التفاعل قديماً):', err.message);
    return null;
  }
}

async function withRateLimitRetry(fn) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const status = err?.status ?? err?.httpStatus;
      const isRateLimit = status === 429 || err?.code === 429;
      const retryAfterMs =
        typeof err?.retryAfter === 'number'
          ? Math.ceil(err.retryAfter * (err.retryAfter < 10 ? 1000 : 1))
          : Math.min(12000, 1200 * Math.pow(1.35, Math.min(attempt, 6)));

      if (!isRateLimit && attempt >= 8) throw err;
      attempt++;
      await sleep(retryAfterMs + 300);
    }
  }
}

async function runInChunks(items, concurrency, worker, onChunkDone) {
  for (let i = 0; i < items.length; i += concurrency) {
    const chunk = items.slice(i, i + concurrency);
    const results = await Promise.allSettled(
      chunk.map((item, idx) => worker(item, i + idx))
    );
    if (onChunkDone) {
      await onChunkDone(results, Math.min(i + chunk.length, items.length), items.length);
    }
    if (i + concurrency < items.length) {
      await sleep(BATCH_DELAY_MS);
    }
  }
}

function buildRolePayload(role, reason, fallbackPermissions = false) {
  const payload = {
    name: role.name,
    hoist: Boolean(role.hoist),
    mentionable: Boolean(role.mentionable),
    reason,
  };

  if (typeof role.color === 'number') {
    payload.color = role.color;
  }

  if (!fallbackPermissions && role.permissions?.bitfield !== undefined) {
    payload.permissions = role.permissions.bitfield;
  }

  return payload;
}

async function createRoleWithRecovery(targetGuild, role, userTag, index, onRetry) {
  let attempt = 0;
  let useFallbackPerms = false;
  const reason = `Exact copy #${index + 1} (${role.name}) by ${userTag}`;

  while (attempt < MAX_WAIT_ATTEMPTS_PER_ROLE) {
    try {
      return await targetGuild.roles.create(buildRolePayload(role, reason, useFallbackPerms));
    } catch (err) {
      const code = err?.code ?? err?.status ?? 'UNKNOWN';
      console.error(`[ROLE ERR] #${index + 1} "${role.name}" | ${code} | ${err.message}`);

      if (err?.code === 30005) {
        throw new Error('وصل السيرفر الهدف للحد الأقصى للرتب (250)');
      }

      if (attempt >= 3 && !useFallbackPerms && (err?.code === 50013 || err?.status === 400)) {
        useFallbackPerms = true;
      }

      attempt++;
      const retryAfterMs =
        typeof err?.retryAfter === 'number'
          ? Math.ceil(err.retryAfter * (err.retryAfter < 10 ? 1000 : 1))
          : Math.min(10000, 1200 * Math.pow(1.25, Math.min(attempt, 6)));

      if (onRetry) {
        await onRetry(role.name, attempt, Math.ceil(retryAfterMs / 1000), code);
      }
      await sleep(retryAfterMs + 300);
    }
  }

  throw new Error(`تعذر إنشاء الرتبة "${role.name}" بعد ${MAX_WAIT_ATTEMPTS_PER_ROLE} محاولات`);
}

async function applyRolePositionsInBatches(targetGuild, positionPayload, batchSize = 40) {
  for (let i = 0; i < positionPayload.length; i += batchSize) {
    const slice = positionPayload.slice(i, i + batchSize);
    await withRateLimitRetry(() => targetGuild.roles.setPositions(slice)).catch(async (err) => {
      console.warn('⚠️ setPositions دفعة فشلت، تجربة فردية:', err.message);
      for (const item of slice) {
        await targetGuild.roles.setPositions([item]).catch(() => null);
        await sleep(180);
      }
    });
    await sleep(250);
  }
}

async function fetchAndValidateGuilds(interaction, sourceId, targetId, requiredPerm) {
  if (sourceId === targetId) {
    await interaction.reply({
      content: '❌ لازم يكون السيرفر المصدر مختلف عن السيرفر الهدف.',
      flags: MessageFlags.Ephemeral,
    });
    return null;
  }

  await interaction.reply({
    embeds: [
      new EmbedBuilder()
        .setColor(0x5865f2)
        .setTitle('⏳ جاري التحقق...')
        .setDescription('🔍 التأكد من وجود البوت في السيرفرين وفحص الصلاحيات...'),
    ],
  });

  const [sourceGuild, targetGuild] = await Promise.all([
    client.guilds.cache.get(sourceId) || client.guilds.fetch(sourceId).catch(() => null),
    client.guilds.cache.get(targetId) || client.guilds.fetch(targetId).catch(() => null),
  ]);

  if (!sourceGuild || !targetGuild) {
    await safeEdit(interaction, {
      embeds: [
        new EmbedBuilder()
          .setColor(0xed4245)
          .setTitle('❌ فشل التحقق')
          .setDescription('لازم البوت يكون داخل السيرفر المصدر والهدف معًا وتكون الآيديهات صحيحة.'),
      ],
    });
    return null;
  }

  const botMember = await targetGuild.members.fetchMe().catch(() => null);
  if (!botMember || !botMember.permissions.has(requiredPerm)) {
    await safeEdit(interaction, {
      embeds: [
        new EmbedBuilder()
          .setColor(0xed4245)
          .setTitle('❌ نقص صلاحيات')
          .setDescription('البوت يحتاج الصلاحية المطلوبة في السيرفر الهدف.'),
      ],
    });
    return null;
  }

  return { sourceGuild, targetGuild, botMember };
}

async function executeCopyRoles(interaction, sourceId, targetId) {
  const checked = await fetchAndValidateGuilds(
    interaction,
    sourceId,
    targetId,
    PermissionFlagsBits.ManageRoles
  );
  if (!checked) return;

  const { sourceGuild, targetGuild, botMember } = checked;
  const startedAt = Date.now();

  const [targetRolesRaw, sourceRolesRaw] = await Promise.all([
    targetGuild.roles.fetch(),
    sourceGuild.roles.fetch(),
  ]);

  const deletableRoles = [...targetRolesRaw.values()].filter(
    (r) => r.id !== targetGuild.id && !r.managed && r.editable
  );

  console.log(`🗑️ بدء حذف ${deletableRoles.length} رتبة من ${targetGuild.name}`);

  let deletedCount = 0;
  let deleteFailed = 0;
  let deleteChunks = 0;

  await runInChunks(
    deletableRoles,
    DELETE_CONCURRENCY,
    async (role) => {
      await withRateLimitRetry(() => role.delete(`Wipe before !نسخ_رتب from ${sourceGuild.name}`));
    },
    async (results, done, total) => {
      deleteChunks++;
      for (const res of results) {
        if (res.status === 'fulfilled') deletedCount++;
        else deleteFailed++;
      }
      if (deleteChunks % 2 === 0 || done === total) {
        const pct = total ? Math.round((done / total) * 100) : 100;
        await safeEdit(interaction, {
          embeds: [
            new EmbedBuilder()
              .setColor(0xed4245)
              .setTitle('🗑️ المرحلة 1/3: تفريغ رتب السيرفر الهدف')
              .setDescription(`${makeBar(pct)} **${pct}%** (${done}/${total})`)
              .addFields(
                { name: '🗑️ محذوفة', value: `${deletedCount}`, inline: true },
                { name: '⚠️ فشل حذفها', value: `${deleteFailed}`, inline: true }
              ),
          ],
        });
      }
    }
  );

  await sleep(600);

  const sourceRolesTopToBottom = [...sourceRolesRaw.values()]
    .filter((r) => !r.managed && r.id !== sourceGuild.id)
    .sort((a, b) => b.position - a.position);

  console.log(`📌 بدء نسخ ${sourceRolesTopToBottom.length} رتبة من ${sourceGuild.name}`);

  const createdRoles = [];
  let createdCount = 0;
  let failedCount = 0;
  let stoppedReason = '';

  for (let i = 0; i < sourceRolesTopToBottom.length; i++) {
    const role = sourceRolesTopToBottom[i];
    const pct = sourceRolesTopToBottom.length
      ? Math.round(((i + 1) / sourceRolesTopToBottom.length) * 100)
      : 100;

    try {
      const created = await createRoleWithRecovery(
        targetGuild,
        role,
        interaction.user.tag,
        i,
        async (roleName, attempt, waitSec, code) => {
          await safeEdit(interaction, {
            embeds: [
              new EmbedBuilder()
                .setColor(0xffa500)
                .setTitle('🔁 إعادة محاولة نسخ رتبة...')
                .setDescription(
                  `${makeBar(pct)} **${pct}%** (${i + 1}/${sourceRolesTopToBottom.length})\n` +
                    `🏷️ الرتبة: \`${roleName}\`\n` +
                    `🔄 المحاولة: **#${attempt}** • رمز: \`${code}\` • انتظار: **${waitSec}s**`
                ),
            ],
          });
        }
      );

      createdCount++;
      createdRoles.push({ created, orderIndex: i });
      console.log(`✅ [${i + 1}/${sourceRolesTopToBottom.length}] ${role.name}`);
    } catch (err) {
      failedCount++;
      console.error(`❌ فشل نهائي على الرتبة "${role.name}": ${err.message}`);
      if (err.message.includes('250')) {
        stoppedReason = err.message;
        break;
      }
    }

    await sleep(CREATE_DELAY_MS);

    if ((i + 1) % 2 === 0 || i + 1 === sourceRolesTopToBottom.length) {
      await safeEdit(interaction, {
        embeds: [
          new EmbedBuilder()
            .setColor(0xfee75c)
            .setTitle('📌 المرحلة 2/3: نسخ الرتب (فوق ← تحت)')
            .setDescription(
              `${makeBar(pct)} **${pct}%** (${i + 1}/${sourceRolesTopToBottom.length})\n` +
                `🏷️ الرتبة الحالية: \`${role.name}\``
            )
            .addFields(
              { name: '✅ تم نسخها', value: `${createdCount}`, inline: true },
              { name: '⚠️ فاشلة', value: `${failedCount}`, inline: true }
            ),
        ],
      });
    }
  }

  const refreshedBot = await targetGuild.members.fetchMe().catch(() => botMember);
  const maxAllowedPos = Math.max(1, refreshedBot.roles.highest.position - 1);

  const positionPayload = createdRoles.map((item) => ({
    role: item.created.id,
    position: Math.max(1, maxAllowedPos - item.orderIndex),
  }));

  if (positionPayload.length > 0) {
    await applyRolePositionsInBatches(targetGuild, positionPayload);
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);

  await safeEdit(interaction, {
    embeds: [
      new EmbedBuilder()
        .setColor(stoppedReason ? 0xffa500 : 0x57f287)
        .setTitle(stoppedReason ? '⚠️ توقف نسخ الرتب' : '🎉 اكتمل نسخ الرتب!')
        .setDescription(
          `من **${sourceGuild.name}** إلى **${targetGuild.name}**\n` +
            `⏱️ المدة: **${elapsedSec} ثانية**` +
            (stoppedReason ? `\n🛑 السبب: **${stoppedReason}**` : '')
        )
        .addFields(
          { name: '🗑️ محذوفة', value: `${deletedCount}`, inline: true },
          { name: '✅ منسوخة', value: `${createdCount}`, inline: true },
          { name: '⚠️ فاشلة', value: `${failedCount + deleteFailed}`, inline: true }
        )
        .setTimestamp(),
    ],
  });
}

async function executeCopyChannels(interaction, sourceId, targetId) {
  const checked = await fetchAndValidateGuilds(
    interaction,
    sourceId,
    targetId,
    PermissionFlagsBits.ManageChannels
  );
  if (!checked) return;

  const { sourceGuild, targetGuild } = checked;
  const startedAt = Date.now();

  const [sourceChannelsRaw, targetChannelsRaw] = await Promise.all([
    sourceGuild.channels.fetch(),
    targetGuild.channels.fetch(),
  ]);

  const targetList = [...targetChannelsRaw.values()].filter((ch) => ch && ch.deletable);
  const nonCategories = targetList.filter((ch) => ch.type !== ChannelType.GuildCategory);
  const categories = targetList.filter((ch) => ch.type === ChannelType.GuildCategory);
  const orderedDeleteList = [...nonCategories, ...categories];

  let deletedCount = 0;
  let deleteFailed = 0;
  let deleteChunks = 0;

  await runInChunks(
    orderedDeleteList,
    DELETE_CONCURRENCY,
    async (ch) => {
      await withRateLimitRetry(() =>
        ch.delete(`Wipe before !نسخ_رومات from ${sourceGuild.name}`)
      );
    },
    async (results, done, total) => {
      deleteChunks++;
      for (const res of results) {
        if (res.status === 'fulfilled') deletedCount++;
        else deleteFailed++;
      }
      if (deleteChunks % 2 === 0 || done === total) {
        const pct = total ? Math.round((done / total) * 100) : 100;
        await safeEdit(interaction, {
          embeds: [
            new EmbedBuilder()
              .setColor(0xed4245)
              .setTitle('🗑️ نسخ الرومات — المرحلة 1/3: تفريغ رومات الهدف')
              .setDescription(`${makeBar(pct)} **${pct}%** (${done}/${total})`)
              .addFields(
                { name: '🗑️ محذوفة', value: `${deletedCount}`, inline: true },
                { name: '⚠️ فشل حذفها', value: `${deleteFailed}`, inline: true }
              ),
          ],
        });
      }
    }
  );

  await sleep(600);

  const sourceChannels = [...sourceChannelsRaw.values()].filter(Boolean);
  const sourceCategories = sourceChannels
    .filter((ch) => ch.type === ChannelType.GuildCategory)
    .sort((a, b) => a.position - b.position);

  const categoryMap = new Map();
  let createdCategories = 0;

  for (let i = 0; i < sourceCategories.length; i++) {
    const cat = sourceCategories[i];
    const createdCat = await withRateLimitRetry(() =>
      targetGuild.channels.create({
        name: cat.name,
        type: ChannelType.GuildCategory,
        position: cat.position,
        reason: `Copy category from ${sourceGuild.name} by ${interaction.user.tag}`,
      })
    );
    categoryMap.set(cat.id, createdCat.id);
    createdCategories++;
    await sleep(CREATE_DELAY_MS);
  }

  const copyableTypes = new Set([
    ChannelType.GuildText,
    ChannelType.GuildVoice,
    ChannelType.GuildAnnouncement,
    ChannelType.GuildForum,
    ChannelType.GuildStageVoice,
  ]);

  const sourceChildren = sourceChannels
    .filter((ch) => copyableTypes.has(ch.type))
    .sort((a, b) => a.position - b.position);

  let createdChannels = 0;
  let failedChannels = 0;

  for (let i = 0; i < sourceChildren.length; i++) {
    const ch = sourceChildren[i];
    const parentId = ch.parentId ? categoryMap.get(ch.parentId) || null : null;

    const payload = {
      name: ch.name,
      type: ch.type,
      parent: parentId,
      position: ch.position,
      reason: `Copy channel from ${sourceGuild.name} by ${interaction.user.tag}`,
    };

    if (typeof ch.topic === 'string' && ch.topic.length > 0 && ch.type !== ChannelType.GuildForum) {
      payload.topic = ch.topic;
    }
    if (typeof ch.nsfw === 'boolean' && ch.type !== ChannelType.GuildVoice) {
      payload.nsfw = ch.nsfw;
    }
    if (typeof ch.rateLimitPerUser === 'number' && ch.type === ChannelType.GuildText) {
      payload.rateLimitPerUser = ch.rateLimitPerUser;
    }
    if (
      typeof ch.bitrate === 'number' &&
      (ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice)
    ) {
      payload.bitrate = Math.min(ch.bitrate, 96000);
    }
    if (typeof ch.userLimit === 'number' && ch.type === ChannelType.GuildVoice) {
      payload.userLimit = ch.userLimit;
    }

    try {
      await withRateLimitRetry(() => targetGuild.channels.create(payload));
      createdChannels++;
    } catch (err) {
      failedChannels++;
      console.error(`[CHANNEL ERR] "${ch.name}" | ${err.message}`);
    }

    if ((i + 1) % 3 === 0 || i + 1 === sourceChildren.length) {
      const pct = sourceChildren.length
        ? Math.round(((i + 1) / sourceChildren.length) * 100)
        : 100;
      await safeEdit(interaction, {
        embeds: [
          new EmbedBuilder()
            .setColor(0xfee75c)
            .setTitle('📌 نسخ الرومات — المرحلة 2/3: إنشاء الرومات (بدون صلاحيات)')
            .setDescription(
              `${makeBar(pct)} **${pct}%** (${i + 1}/${sourceChildren.length})\n` +
                `📁 الروم الحالي: \`${ch.name}\``
            )
            .addFields(
              { name: '📂 كاتيجوريات', value: `${createdCategories}`, inline: true },
              { name: '💬 رومات منسوخة', value: `${createdChannels}`, inline: true },
              { name: '⚠️ فاشلة', value: `${failedChannels}`, inline: true }
            ),
        ],
      });
    }

    await sleep(CREATE_DELAY_MS);
  }

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);

  await safeEdit(interaction, {
    embeds: [
      new EmbedBuilder()
        .setColor(0x57f287)
        .setTitle('🎉 اكتمل نسخ الرومات بنفس الترتيب!')
        .setDescription(
          `من **${sourceGuild.name}** إلى **${targetGuild.name}**\n` +
            `⏱️ المدة: **${elapsedSec} ثانية** • 🔒 بدون أي صلاحيات.`
        )
        .addFields(
          { name: '🗑️ محذوفة', value: `${deletedCount}`, inline: true },
          { name: '📂 كاتيجوريات', value: `${createdCategories}`, inline: true },
          { name: '💬 رومات منسوخة', value: `${createdChannels}`, inline: true }
        )
        .setTimestamp(),
    ],
  });
}

client.once(Events.ClientReady, () => {
  console.log(`✅ البوت جاهز: ${client.user.tag} (${CLIENT_ID})`);
});

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || !message.guild) return;
  if (!message.content.startsWith(PREFIX)) return;

  const cmd = message.content.slice(PREFIX.length).trim().split(/\s+/)[0];
  if (!cmd) return;

  if (OWNER_ID && message.author.id !== OWNER_ID) {
    return message.reply('⛔ هذا الأمر مخصص لصاحب البوت فقط.');
  }

  if (cmd === 'نسخ_رتب' || cmd.toUpperCase() === 'CA') {
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('open_modal_roles')
        .setLabel('📋 إدخال آيديهات نسخ الرتب')
        .setStyle(ButtonStyle.Danger)
    );

    return message.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(0xed4245)
          .setTitle('📋 نسخ الرتب')
          .setDescription('اضغط الزر لإدخال آيدي السيرفر المصدر والهدف.'),
      ],
      components: [row],
    });
  }

  if (cmd === 'نسخ_رومات') {
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId('open_modal_channels')
        .setLabel('📁 إدخال آيديهات نسخ الرومات')
        .setStyle(ButtonStyle.Primary)
    );

    return message.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(0x5865f2)
          .setTitle('📁 نسخ الرومات (بدون صلاحيات)')
          .setDescription('اضغط الزر لإدخال آيدي السيرفر المصدر والهدف.'),
      ],
      components: [row],
    });
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isButton()) {
    if (OWNER_ID && interaction.user.id !== OWNER_ID) {
      return interaction.reply({
        content: '⛔ هذا الزر مخصص لصاحب البوت فقط.',
        flags: MessageFlags.Ephemeral,
      });
    }

    if (interaction.customId === 'open_modal_roles' || interaction.customId === 'open_modal_channels') {
      const isRoles = interaction.customId === 'open_modal_roles';
      const modal = new ModalBuilder()
        .setCustomId(isRoles ? 'submit_copy_roles' : 'submit_copy_channels')
        .setTitle(isRoles ? 'نسخ الرتب بين السيرفرات' : 'نسخ الرومات بين السيرفرات');

      const sourceInput = new TextInputBuilder()
        .setCustomId('source_guild_id')
        .setLabel('آيدي السيرفر المصدر (اللي بننسخ منه)')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      const targetInput = new TextInputBuilder()
        .setCustomId('target_guild_id')
        .setLabel('آيدي السيرفر الهدف (اللي بينحذف وينسخ فيه)')
        .setStyle(TextInputStyle.Short)
        .setRequired(true);

      modal.addComponents(
        new ActionRowBuilder().addComponents(sourceInput),
        new ActionRowBuilder().addComponents(targetInput)
      );

      return interaction.showModal(modal);
    }
  }

  if (interaction.isModalSubmit()) {
    const sourceId = interaction.fields.getTextInputValue('source_guild_id').trim();
    const targetId = interaction.fields.getTextInputValue('target_guild_id').trim();

    if (interaction.customId === 'submit_copy_roles') {
      return executeCopyRoles(interaction, sourceId, targetId);
    }
    if (interaction.customId === 'submit_copy_channels') {
      return executeCopyChannels(interaction, sourceId, targetId);
    }
  }
});

client.login(TOKEN);
