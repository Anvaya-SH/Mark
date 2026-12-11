import React from 'react';
import { motion } from 'framer-motion';
import type { ChatMessage } from '@shared/types';
import { Clock } from 'lucide-react';
import { ProductCards } from './ProductCards';
import { CalendarCard, CodeCard, FlightListCard, TableCard } from './DataCards';
import { ChartCard, MetricsGridCard, TimelineCard } from './MetricAndVisualCards';
import {
  ImagesGalleryCard,
  LinkUnfurlCard,
  SiteCommentsCard,
  SummaryCard,
  TextTemplateCard,
  WebsiteHeroCard,
} from './PageAndDraftCards';
import {
  ActionItemsCard,
  CallPlanCard,
  ChoicesCard,
  ConnectConnectorCard,
  DeclinedCard,
  OrderSummaryCard,
} from './ActionAndOrderCards';

interface MessageCardDispatcherProps {
  message: ChatMessage;
  hasOrnament?: boolean;
  onSendMessage: (text: string) => void;
  onReplyMessage?: (msg: ChatMessage) => void;
  onSubmitChoices: (msgId: string, answers: Record<number, string[]>, summaryText: string) => void;
  onToggleActionItem: (msgId: string, itemId: string) => void;
  onPayOrder: (msgId: string) => Promise<void>;
  onEndCall: (msgId: string) => Promise<void>;
  onOpenSite: (projectId: string) => void;
  onConnectConnector: (connectorId: string) => void;
  onOpenScheduledTask?: (taskId: string) => void;
}

export const MessageCardDispatcher: React.FC<MessageCardDispatcherProps> = ({
  message,
  hasOrnament = false,
  onSendMessage,
  onReplyMessage,
  onSubmitChoices,
  onToggleActionItem,
  onPayOrder,
  onEndCall,
  onOpenSite,
  onConnectConnector,
  onOpenScheduledTask,
}) => {
  const p = message.presentation;
  if (!p) return null;

  const scheduledOrnament = p.ornament?.scheduledTaskName && (
    <motion.button
      type="button"
      whileTap={{ scale: 0.97 }}
      onClick={() => p.ornament?.scheduledTaskId && onOpenScheduledTask?.(p.ornament.scheduledTaskId)}
      data-testid="scheduled-task-pill"
      className="mb-1.5 inline-flex items-center gap-1 rounded-full bg-[var(--fill-tertiary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--hover-wash)] transition-colors duration-150 cursor-pointer"
    >
      <Clock className="h-3 w-3" />
      <span>{p.ornament.scheduledTaskName}</span>
    </motion.button>
  );

  let cardNode: React.ReactNode = null;

  switch (p.kind) {
    case 'product_grid':
      if (p.products) cardNode = <ProductCards title={p.title} products={p.products} layout="grid" />;
      break;
    case 'product_list':
      if (p.products) cardNode = <ProductCards title={p.title} products={p.products} layout="list" />;
      break;
    case 'flight_list':
      if (p.flights) cardNode = <FlightListCard title={p.title} flights={p.flights} />;
      break;
    case 'table':
      if (p.table) cardNode = <TableCard table={p.table} hasOrnament={hasOrnament} />;
      break;
    case 'calendar':
      if (p.event) cardNode = <CalendarCard event={p.event} />;
      break;
    case 'code':
      if (p.source) cardNode = <CodeCard title={p.title} language={p.language} source={p.source} />;
      break;
    case 'summary':
    case 'document':
      if (p.markdown) {
        cardNode = (
          <SummaryCard
            messageId={message.id}
            title={p.title}
            origin={p.origin}
            docType={p.docType}
            markdown={p.markdown}
            onReply={onReplyMessage ? () => onReplyMessage(message) : undefined}
          />
        );
      }
      break;
    case 'metrics':
      if (p.metrics) {
        cardNode = <MetricsGridCard title={p.title} subtitle={p.subtitle} metrics={p.metrics} />;
      }
      break;
    case 'timeline':
      if (p.timeline) {
        cardNode = <TimelineCard title={p.title} subtitle={p.subtitle} timeline={p.timeline} />;
      }
      break;
    case 'chart':
      if (p.chart) {
        cardNode = <ChartCard title={p.title} subtitle={p.subtitle} chart={p.chart} />;
      }
      break;
    case 'checklist':
      if (p.actionItems) {
        cardNode = (
          <ActionItemsCard
            title={p.title}
            items={p.actionItems}
            onToggle={(itemId) => onToggleActionItem(message.id, itemId)}
          />
        );
      }
      break;
    case 'text_template':
      if (p.body) {
        cardNode = (
          <TextTemplateCard
            title={p.title}
            body={p.body}
            onSendDraft={(draft) => onSendMessage(draft)}
          />
        );
      }
      break;
    case 'order_summary':
      if (p.order) {
        cardNode = <OrderSummaryCard order={p.order} onPayOrder={() => onPayOrder(message.id)} />;
      }
      break;
    case 'call_plan':
      if (p.callPlan) {
        cardNode = <CallPlanCard plan={p.callPlan} onEndCall={() => onEndCall(message.id)} />;
      }
      break;
    case 'action_items':
      if (p.actionItems) {
        cardNode = (
          <ActionItemsCard
            title={p.title}
            items={p.actionItems}
            onToggle={(itemId) => onToggleActionItem(message.id, itemId)}
          />
        );
      }
      break;
    case 'choices':
      if (p.choices) {
        cardNode = (
          <ChoicesCard
            data={p.choices}
            onSubmit={(answers, summary) => onSubmitChoices(message.id, answers, summary)}
          />
        );
      }
      break;
    case 'website_hero':
      if (p.site) cardNode = <WebsiteHeroCard site={p.site} onOpenSite={onOpenSite} />;
      break;
    case 'site_comments':
      if (p.siteComments) {
        cardNode = (
          <SiteCommentsCard
            projectId={p.siteComments.projectId}
            threads={p.siteComments.threads}
            onOpenSite={onOpenSite}
          />
        );
      }
      break;
    case 'links':
      if (p.site) {
        cardNode = <WebsiteHeroCard site={p.site} onOpenSite={onOpenSite} />;
      } else if (p.links) {
        cardNode = <LinkUnfurlCard links={p.links} />;
      }
      break;
    case 'images':
      if (p.images) cardNode = <ImagesGalleryCard images={p.images} />;
      break;
    case 'connect_connector':
      if (p.connector) {
        cardNode = <ConnectConnectorCard connector={p.connector} onConnect={onConnectConnector} />;
      }
      break;
    case 'declined':
      cardNode = <DeclinedCard reason={p.declined?.reason} />;
      break;
    default:
      break;
  }

  if (!cardNode && !scheduledOrnament) return null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 6, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.24, ease: [0.2, 0.9, 0.3, 1.08] }}
      className="flex flex-col items-start"
    >
      {scheduledOrnament}
      {cardNode}
    </motion.div>
  );
};
