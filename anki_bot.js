// anki_bot.js
require('dotenv').config();
const { Client, GatewayIntentBits, Partials, Events, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, PermissionsBitField, Collection } = require('discord.js');
const mongoose = require('mongoose');
const crypto = require('crypto');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent // 👈 مهم جدًا
  ],
  partials: [Partials.Channel]
});

/* =======================
   Mongo Schemas & Models
   ======================= */
const questionSchema = new mongoose.Schema({
  question: { type: String, required: true },
  options: { type: [String], required: true }, // e.g. ["عدوى","هيرنيا",...]
  correctIndex: { type: Number, required: true }, // 0..4
  explanation: { type: String, default: "" },
  specialty: { type: String, index: true }, // e.g. "surgery", "medicine"
  // SM-2 fields:
  easeFactor: { type: Number, default: 2.5 },
  interval: { type: Number, default: 0 }, // in days
  repetitions: { type: Number, default: 0 },
  nextReview: { type: Date, default: Date.now },
  // stats
  totalAnswers: { type: Number, default: 0 },
  correctAnswers: { type: Number, default: 0 }
});
const Question = mongoose.model('Question', questionSchema);

const userStatSchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  specialty: { type: String, required: true, index: true },
  totalAnswered: { type: Number, default: 0 },
  correct: { type: Number, default: 0 },
  avgRating: { type: Number, default: 0 }, // weighted rolling average
});
userStatSchema.index({ userId: 1, specialty: 1 }, { unique: true });
const UserStat = mongoose.model('UserStat', userStatSchema);

/* =======================
   Utilities & SM-2 Logic
   ======================= */
function uid(len = 8) {
  return crypto.randomBytes(len).toString('hex');
}

/**
 * Apply SM-2 update based on rating (1..5)
 * Mutates question doc (mongoose doc) and returns it.
 */
function applySM2(questionDoc, rating) {
  // rating expected 1..5
  if (rating < 3) {
    questionDoc.repetitions = 0;
    questionDoc.interval = 1;
  } else {
    if (questionDoc.repetitions === 0) {
      questionDoc.interval = 1;
    } else if (questionDoc.repetitions === 1) {
      questionDoc.interval = 6;
    } else {
      questionDoc.interval = Math.round(questionDoc.interval * questionDoc.easeFactor);
      if (questionDoc.interval < 1) questionDoc.interval = 1;
    }
    questionDoc.repetitions += 1;
  }

  // Update easeFactor
  // easeFactor = easeFactor + (0.1 - (5 - rating) * (0.08 + (5 - rating) * 0.02))
  const efDelta = (0.1 - (5 - rating) * (0.08 + (5 - rating) * 0.02));
  questionDoc.easeFactor = Math.max(1.3, questionDoc.easeFactor + efDelta); // enforce lower bound 1.3

  // nextReview = now + interval days
  const next = new Date();
  next.setDate(next.getDate() + questionDoc.interval);
  questionDoc.nextReview = next;

  return questionDoc;
}

/* =======================
   Session management
   ======================= */
// Keep sessions in memory: { sessionId: { userId, specialty, questions: [docs], currentIndex, interactionMessageId, guildId, channelId, stats } }
const sessions = new Map();

/* =======================
   UI Helpers (Buttons & Embeds)
   ======================= */
const MAX_BUTTONS_PER_ROW = 5;

function makeSpecialtyButtons(specialties = [], includeStats = true) {
  // specialties: array of { id: 'surgery', label: '🔪 Surgery' }
  const rows = [];
  let row = new ActionRowBuilder();
  let countInRow = 0;

  for (const s of specialties) {
    if (countInRow >= MAX_BUTTONS_PER_ROW) {
      rows.push(row);
      row = new ActionRowBuilder();
      countInRow = 0;
    }
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`spec_${s.id}`)
        .setLabel(s.label)
        .setStyle(ButtonStyle.Secondary)
    );
    countInRow++;
  }

  // Add "عام" and "عشوائي" if not present
  if (countInRow >= MAX_BUTTONS_PER_ROW) {
    rows.push(row);
    row = new ActionRowBuilder();
    countInRow = 0;
  }
  row.addComponents(
    new ButtonBuilder().setCustomId('spec_random').setLabel('عام / عشوائي').setStyle(ButtonStyle.Secondary)
  );
  if (includeStats) {
    if (countInRow + 1 >= MAX_BUTTONS_PER_ROW) {
      rows.push(row);
      row = new ActionRowBuilder();
    }
    row.addComponents(new ButtonBuilder().setCustomId('view_stats').setLabel('إحصائياتي').setStyle(ButtonStyle.Success));
  }
  rows.push(row);
  return rows;
}

function makeCountButtons() {
  // Returns rows of buttons for selecting number of questions: 5,10,15,20,25
  // Keep them in a single row if <=5
  const row = new ActionRowBuilder();
  [5, 10, 15, 20, 25].forEach(n => {
    row.addComponents(
      new ButtonBuilder().setCustomId(`count_${n}`).setLabel(`${n}`).setStyle(ButtonStyle.Secondary)
    );
  });
  return [row];
}

function makeOptionButtons(sessionId, numOptions) {
  // numOptions up to 5. Buttons labels A,B,C,D,E
  const labels = ['A', 'B', 'C', 'D', 'E'].slice(0, numOptions);
  const row = new ActionRowBuilder();
  for (let i = 0; i < labels.length; i++) {
    row.addComponents(
      new ButtonBuilder().setCustomId(`ans_${sessionId}_${i}`).setLabel(labels[i]).setStyle(ButtonStyle.Secondary)
    );
  }
  // pad to not exceed row limit - single row is fine (<=5)
  return [row];
}

function makeRatingButtons(sessionId) {
  // 1..5 rating
  const row = new ActionRowBuilder();
  [1,2,3,4,5].forEach(n => {
    row.addComponents(
      new ButtonBuilder().setCustomId(`rate_${sessionId}_${n}`).setLabel(String(n)).setStyle(ButtonStyle.Secondary)
    );
  });
  // also add 'رجوع' button to go to specialties (within another row)
  const backRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`back_${sessionId}`).setLabel('🔙 رجوع للتخصصات').setStyle(ButtonStyle.Secondary)
  );
  return [row];
}

function questionEmbedTemplate(qDoc, index, total) {
  const embed = new EmbedBuilder()
    .setTitle(`سؤال ${index + 1} / ${total}`)
    .setDescription(qDoc.question)
    .addFields(
      qDoc.options.map((opt, i) => ({ name: String.fromCharCode(65 + i), value: opt, inline: true }))
    )
    .setFooter({ text: `التخصص: ${qDoc.specialty}` })
    .setColor(0x00AE86);
  return embed;
}

function resultEmbedTemplate(qDoc, chosenIndex, wasCorrect) {
  const embed = new EmbedBuilder()
    .setTitle(wasCorrect ? '✅ إجابة صحيحة' : '❌ إجابة خاطئة')
    .setDescription(qDoc.question)
    .addFields(
      qDoc.options.map((opt, i) => {
        let name = `${String.fromCharCode(65 + i)}${i === qDoc.correctIndex ? ' ✅' : ''}${i === chosenIndex && !wasCorrect ? ' ❌' : ''}`;
        return { name, value: opt, inline: true };
      })
    )
    .addFields({ name: 'الشرح', value: qDoc.explanation || 'لا يوجد شرح.' })
    .setColor(wasCorrect ? 0x22bb33 : 0xdd3333);
  return embed;
}

/* =======================
   Command registration minimal (message-based)
   ======================= */
// For simplicity, we'll use a message command: when a user types "انكي" in a guild channel, bot responds with interactive panel.
// You can convert later to slash commands if wanted.

client.on('messageCreate', async (msg) => {
  if (msg.author.bot) return;
  if (!msg.guild) return;
  const content = msg.content.trim();
  if (content === "انكي") {
    // show specialties (query distinct specialties in DB)
const specialties = await Question.distinct('specialty').catch(() => []);
const buttonsInfo = specialties.map(s => ({
  id: String(s || 'unknown'),
  label: String(s || 'غير محدد')
}));
    // If no specialties yet, show message
    const embed = new EmbedBuilder()
      .setTitle('قائمة التخصصات')
      .setDescription('اختر التخصص الذي ترغب بمراجعته أو اضغط "عام / عشوائي".\nكما يمكنك عرض إحصائياتك الخاصة.\n\n*بعد اختيار التخصص اختر عدد الأسئلة*')
      .setColor(0x0077ff);
    const rows = makeSpecialtyButtons(buttonsInfo, true);
    // send initial message and collect interactions
    const sent = await msg.channel.send({ embeds: [embed], components: rows });
    // no further action here; collectors for buttons handled globally
  }
});

/* =======================
   Global Interaction Handling (Buttons)
   ======================= */
client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (!interaction.isButton()) return;

    const customId = interaction.customId;
    // If specialty selected: spec_<id>
    if (customId.startsWith('spec_') || customId === 'spec_random') {
      // Build session skeleton and prompt for count
      const specId = customId === 'spec_random' ? 'random' : customId.replace('spec_', '');
      const sessionId = uid(6);
      const session = {
        id: sessionId,
        userId: interaction.user.id,
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        specialty: specId,
        questions: [],
        currentIndex: 0,
        stats: { answered: 0, correct: 0, ratingsSum: 0 }
      };
      sessions.set(sessionId, session);

      // update same message: ask for count
      const embed = new EmbedBuilder()
        .setTitle('كم عدد الأسئلة؟')
        .setDescription(`التخصص: ${specId === 'random' ? 'عام / عشوائي' : specId}\nاختر عدد الأسئلة التي تريد مراجعتها الآن.`)
        .setColor(0x00AAFF);
      const rows = makeCountButtons();
      // add a back button row to return to specialties
      const backRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`backToSpecs_${sessionId}`).setLabel('🔙 رجوع للتخصصات').setStyle(ButtonStyle.Danger)
      );
      rows.push(backRow);

      await interaction.update({ embeds: [embed], components: rows });
      return;
    }

    // back to specialties - session created earlier
    if (customId.startsWith('backToSpecs_')) {
      // Present specialties again
      const sessionId = customId.replace('backToSpecs_', '');
      sessions.delete(sessionId);
      const specialties = await Question.distinct('specialty').catch(() => []);
      const buttonsInfo = specialties.map(s => ({ id: s, label: s }));
      const embed = new EmbedBuilder()
        .setTitle('قائمة التخصصات')
        .setDescription('اختر التخصص الذي ترغب بمراجعته أو اضغط "عام / عشوائي".\nكما يمكنك عرض إحصائياتك الخاصة.')
        .setColor(0x0077ff);
      const rows = makeSpecialtyButtons(buttonsInfo, true);
      await interaction.update({ embeds: [embed], components: rows });
      return;
    }

    // view stats
    if (customId === 'view_stats') {
      // Query DB for user's stats across specialties
      const stats = await UserStat.find({ userId: interaction.user.id }).lean();
      if (!stats || stats.length === 0) {
        const embed = new EmbedBuilder().setTitle('لا توجد إحصائيات').setDescription('لم تقم بمراجعة أي أسئلة بعد. ابدأ الآن!').setColor(0xffcc00);
        await interaction.update({ embeds: [embed], components: [] });
        return;
      }
      const embed = new EmbedBuilder().setTitle('إحصائياتك العامة')
        .setColor(0x00cc99);
      for (const s of stats) {
        const pct = s.totalAnswered > 0 ? Math.round((s.correct / s.totalAnswered) * 100) : 0;
        embed.addFields({ name: s.specialty, value: `مُجيب: ${s.totalAnswered} — صحيحة: ${s.correct} (${pct}%) — متوسط تقييم: ${s.avgRating.toFixed(2)}`, inline: false });
      }
      // add back button
      const back = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('back_to_specs_from_stats').setLabel('🔙 رجوع').setStyle(ButtonStyle.Danger)
      );
      await interaction.update({ embeds: [embed], components: [back] });
      return;
    }
    if (customId === 'back_to_specs_from_stats') {
      const specialties = await Question.distinct('specialty').catch(() => []);
      const buttonsInfo = specialties.map(s => ({ id: s, label: s }));
      const embed = new EmbedBuilder()
        .setTitle('قائمة التخصصات')
        .setDescription('اختر التخصص الذي ترغب بمراجعته أو اضغط "عام / عشوائي".\nكما يمكنك عرض إحصائياتك الخاصة.')
        .setColor(0x0077ff);
      const rows = makeSpecialtyButtons(buttonsInfo, true);
      await interaction.update({ embeds: [embed], components: rows });
      return;
    }

    // count selection: count_<n>
    if (customId.startsWith('count_')) {
      const count = parseInt(customId.replace('count_', ''), 10);
      // Find session: the previous session ID is included in "backToSpecs" but here we created session with uid and returned; find the only session for this user with specialty set and not started
      let session;
      for (const s of sessions.values()) {
        if (s.userId === interaction.user.id && s.questions.length === 0) {
          session = s;
          break;
        }
      }
      if (!session) {
        await interaction.reply({ content: 'لم أجد جلسة نشطة. ابدأ من جديد بكتابة "انكي".', ephemeral: true });
        return;
      }

      // Fetch questions for this session based on specialty and nextReview
      const now = new Date();
      let query = { nextReview: { $lte: now } };
      if (session.specialty !== 'random') {
        query.specialty = session.specialty;
      }
      // Prefer due questions, but if not enough, include new ones (nextReview in future) or all of that specialty.
      let questions = await Question.find(query).sort({ nextReview: 1 }).limit(count).exec();
      if (questions.length < count) {
        // pull additional questions from the specialty (or all) excluding ones already fetched
        const extrasQuery = {};
        if (session.specialty !== 'random') extrasQuery.specialty = session.specialty;
        extrasQuery._id = { $nin: questions.map(q => q._id) };
        const extras = await Question.find(extrasQuery).limit(count - questions.length).exec();
        questions = questions.concat(extras);
      }
      if (questions.length === 0) {
        await interaction.update({ content: 'لا توجد أسئلة متاحة الآن لهذا التخصص.', embeds: [], components: [] });
        sessions.delete(session.id);
        return;
      }
      // limit to the required count
      session.questions = questions.slice(0, count);
      session.currentIndex = 0;
      session.totalCount = session.questions.length;
      // Save message id? We'll use interaction.update to replace content
      // Show first question
      const qDoc = session.questions[0];
      const embed = questionEmbedTemplate(qDoc, 0, session.totalCount);
      const optionRows = makeOptionButtons(session.id, qDoc.options.length);
      await interaction.update({ embeds: [embed], components: optionRows });
      return;
    }

    // Back to specialties while in session (rating 'back' maybe)
    if (customId.startsWith('back_')) {
      const sessionId = customId.replace('back_', '');
      // delete session and show specialties
      sessions.delete(sessionId);
      const specialties = await Question.distinct('specialty').catch(() => []);
      const buttonsInfo = specialties.map(s => ({ id: s, label: s }));
      const embed = new EmbedBuilder()
        .setTitle('قائمة التخصصات')
        .setDescription('اختر التخصص الذي ترغب بمراجعته أو اضغط "عام / عشوائي".')
        .setColor(0x0077ff);
      const rows = makeSpecialtyButtons(buttonsInfo, true);
      await interaction.update({ embeds: [embed], components: rows });
      return;
    }

    // Answer buttons: ans_<sessionId>_<optionIndex>
    if (customId.startsWith('ans_')) {
      const parts = customId.split('_');
      const sessionId = parts[1];
      const chosenIndex = parseInt(parts[2], 10);
      const session = sessions.get(sessionId);
      if (!session) {
        await interaction.reply({ content: 'هذه الجلسة انتهت أو غير موجودة. ابدأ من جديد بكتابة "انكي".', ephemeral: true });
        return;
      }
      // Ensure only owner can interact
      if (interaction.user.id !== session.userId) {
        await interaction.reply({ content: 'هذه الجلسة تخص مستخدم آخر.', ephemeral: true });
        return;
      }
      const qDoc = session.questions[session.currentIndex];
      const wasCorrect = (chosenIndex === qDoc.correctIndex);

      // Update question stats immediately (do not persist SM2 until rating given)
      qDoc.totalAnswers = (qDoc.totalAnswers || 0) + 1;
      if (wasCorrect) qDoc.correctAnswers = (qDoc.correctAnswers || 0) + 1;
      await qDoc.save();

      // Save lastChosen in session to use when rating arrives
      session.lastAnswer = { chosenIndex, wasCorrect, qId: qDoc._id };

      // Show result embed + rating buttons
      const embed = resultEmbedTemplate(qDoc, chosenIndex, wasCorrect);
      const ratingRows = makeRatingButtons(sessionId);
      await interaction.update({ embeds: [embed], components: ratingRows });
      return;
    }

    // Rating buttons: rate_<sessionId>_<rating>
    if (customId.startsWith('rate_')) {
      const parts = customId.split('_');
      const sessionId = parts[1];
      const rating = parseInt(parts[2], 10);
      const session = sessions.get(sessionId);
      if (!session) {
        await interaction.reply({ content: 'الجلسة انتهت أو غير موجودة.', ephemeral: true });
        return;
      }
      if (interaction.user.id !== session.userId) {
        await interaction.reply({ content: 'هذه الجلسة تخص مستخدم آخر.', ephemeral: true });
        return;
      }
      if (!session.lastAnswer) {
        await interaction.reply({ content: 'لا يوجد إجابة سابقة لتقييمها.', ephemeral: true });
        return;
      }
      // Load question doc
      const qDoc = await Question.findById(session.lastAnswer.qId);
      if (!qDoc) {
        await interaction.reply({ content: 'لم أجد السؤال في قاعدة البيانات.', ephemeral: true });
        return;
      }

      // apply SM2 and update question
      applySM2(qDoc, rating);
      await qDoc.save();

      // update user stats
      const specialtyName = qDoc.specialty || 'general';
      const us = await UserStat.findOneAndUpdate(
        { userId: session.userId, specialty: specialtyName },
        {
          $inc: {
            totalAnswered: 1,
            correct: session.lastAnswer.wasCorrect ? 1 : 0
          }
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      // update avgRating rolling (simple)
      const prevAvg = us.avgRating || 0;
      const prevCount = us.totalAnswered - 1;
      us.avgRating = prevCount > 0 ? ((prevAvg * prevCount) + rating) / (prevCount + 1) : rating;
      await us.save();

      // update session quick stats
      session.stats.answered += 1;
      if (session.lastAnswer.wasCorrect) session.stats.correct += 1;
      session.stats.ratingsSum += rating;

      // move to next question automatically
      session.currentIndex += 1;
      session.lastAnswer = null;

      if (session.currentIndex >= session.totalCount) {
        // finished session
        const embed = new EmbedBuilder()
          .setTitle('انتهت الجلسة')
          .setDescription(`أجبت على ${session.stats.answered} سؤال.\nصحيح: ${session.stats.correct}`)
          .addFields(
            { name: 'نسبة الصحة', value: `${session.stats.answered > 0 ? Math.round(session.stats.correct / session.stats.answered * 100) : 0}%`, inline: true },
            { name: 'متوسط التقييم', value: `${session.stats.answered > 0 ? (session.stats.ratingsSum / session.stats.answered).toFixed(2) : 'N/A'}`, inline: true }
          )
          .setColor(0x00cc88);
        // Add button to return to specialties
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('back_to_specs_after_finish').setLabel('🔙 رجوع للتخصصات').setStyle(ButtonStyle.Secondary)
        );
        sessions.delete(sessionId);
        await interaction.update({ embeds: [embed], components: [row] });
        return;
      } else {
        // send next question by editing same message
        const nextQ = session.questions[session.currentIndex];
        const embed = questionEmbedTemplate(nextQ, session.currentIndex, session.totalCount);
        const optionRows = makeOptionButtons(session.id, nextQ.options.length);
        await interaction.update({ embeds: [embed], components: optionRows });
        return;
      }
    }

    // after session finished back button
    if (customId === 'back_to_specs_after_finish') {
      const specialties = await Question.distinct('specialty').catch(() => []);
      const buttonsInfo = specialties.map(s => ({ id: s, label: s }));
      const embed = new EmbedBuilder()
        .setTitle('قائمة التخصصات')
        .setDescription('اختر التخصص الذي ترغب بمراجعته أو اضغط "عام / عشوائي".')
        .setColor(0x0077ff);
      const rows = makeSpecialtyButtons(buttonsInfo, true);
      await interaction.update({ embeds: [embed], components: rows });
      return;
    }

  } catch (err) {
    console.error('Interaction handler error:', err);
    try {
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp({ content: 'حدث خطأ داخلي، حاول مرة أخرى لاحقًا.', ephemeral: true });
      } else {
        await interaction.reply({ content: 'حدث خطأ داخلي، حاول مرة أخرى لاحقًا.', ephemeral: true });
      }
    } catch (e) { /* ignore */ }
  }
});

/* =======================
   Startup & DB connect
   ======================= */
(async () => {
  try {
    const MONGO_URI = process.env.MONGO_URI || "mongodb+srv://Nael:i8VFiKISASCUzX5O@discordbot.wzwjonu.mongodb.net/?retryWrites=true&w=majority&appName=DiscordBot";
    await mongoose.connect(MONGO_URI, { dbName: 'MusicBot' });
    console.log('MongoDB connected');

    client.on(Events.ClientReady, async () => {
      console.log(`Logged in as ${client.user.tag}`);
      // Ensure nothing else for now
    });

    await client.login(process.env.BOT_TOKEN);
  } catch (e) {
    console.error('Startup error:', e);
    process.exit(1);
  }
})();
