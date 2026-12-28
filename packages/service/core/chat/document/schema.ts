import { connectionMongo, getMongoModel } from '../../../common/mongo';
import type { ChatDocument } from './type';

const { Schema } = connectionMongo;
const schema = new Schema(
  {
    teamId: { type: Schema.Types.ObjectId, required: true },
    appId: { type: Schema.Types.ObjectId, required: true },
    chatId: { type: String, required: true },
    chatRecordId: { type: Schema.Types.ObjectId, required: true },
    uid: { type: String, required: true },
    docId: { type: String, required: true, unique: true },
    title: { type: String, required: true },
    version: { type: Number, required: true },
    blocks: [
      {
        _id: false,
        blockId: Number,
        type: { type: String },
        markdown: String,
        // 为 true 时该内容块排在横向页上；未设置即纵向
        landscape: Boolean
      }
    ],
    blockSeq: { type: Number, required: true },
    requestIds: [String],
    lastChanges: [Schema.Types.Mixed],
    createTime: { type: Date, default: Date.now },
    updateTime: { type: Date, default: Date.now }
  },
  { versionKey: false }
);

schema.index({ appId: 1, chatId: 1, teamId: 1, uid: 1, chatRecordId: 1, createTime: 1 });
schema.index({ chatRecordId: 1, requestIds: 1 }, { unique: true });

export const MongoChatDocument = getMongoModel<ChatDocument>('chat_documents', schema);
