import React from 'react';
import type { ChatMessage } from '@shared/types';
import { MarkClockIcon } from '../MarkIcons';
import { Button } from '../ui/Button';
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
  CountdownCard,
  DiffCard,
  FaqCard,
  FormCard,
  ItineraryCard,
  KanbanCard,
  OutlineCard,
  PlacesCard,
  PlaylistCard,
  PollCard,
  ProsConsCard,
  QuizCard,
  QuoteCard,
  RatingCard,
  StepsCard,
  VideoCard,
} from './GenAiCards';
import {
  ActionItemsCard,
  CallPlanCard,
  ChoicesCard,
  ConnectConnectorCard,
  DeclinedCard,
  OrderSummaryCard,
} from './ActionAndOrderCards';

class CardErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error) {
    console.error('[card-render] suppressed malformed card:', error.message);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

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
  const p = message?.presentation;
  if (!p || typeof p !== 'object') return null;

  const scheduledOrnament = p.ornament?.scheduledTaskName && (
    <div className="mb-2 min-w-0 max-w-full">
      <Button
        type="button"
        size="sm"
        material="clear"
        className="min-h-11 max-w-full"
        icon={<MarkClockIcon size={14} />}
        onClick={() => p.ornament?.scheduledTaskId && onOpenScheduledTask?.(p.ornament.scheduledTaskId)}
        data-testid="scheduled-task-pill"
      >
        <span className="min-w-0 truncate" title={p.ornament.scheduledTaskName}>{p.ornament.scheduledTaskName}</span>
      </Button>
    </div>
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
            onSendDraft={(txt) => onSendMessage(txt)}
          />
        );
      }
      break;
    case 'website_hero':
      if (p.site) {
        cardNode = <WebsiteHeroCard site={p.site} onOpenSite={onOpenSite} />;
      }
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
      if (p.images) {
        cardNode = <ImagesGalleryCard images={p.images} />;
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
            key={message.id}
            data={p.choices}
            onSubmit={(answers, summaryText) => onSubmitChoices(message.id, answers, summaryText)}
          />
        );
      }
      break;
    case 'quiz':
      if (p.quiz) cardNode = <QuizCard key={message.id} title={p.title || p.quiz.title} questions={p.quiz.questions} />;
      break;
    case 'itinerary':
      if (p.itinerary) cardNode = <ItineraryCard title={p.title} destination={p.itinerary.destination} days={p.itinerary.days} />;
      break;
    case 'pros_cons':
      if (p.prosCons) cardNode = <ProsConsCard title={p.title} pros={p.prosCons.pros} cons={p.prosCons.cons} verdict={p.prosCons.verdict} />;
      break;
    case 'faq':
      if (p.faq) cardNode = <FaqCard key={message.id} title={p.title} items={p.faq.items} />;
      break;
    case 'kanban':
      if (p.kanban) cardNode = <KanbanCard title={p.title} columns={p.kanban.columns} />;
      break;
    case 'steps':
      if (p.steps) cardNode = <StepsCard key={message.id} title={p.title} steps={p.steps.steps} />;
      break;
    case 'countdown':
      if (p.countdown) cardNode = <CountdownCard title={p.title} targetAt={p.countdown.targetAt} note={p.countdown.note} />;
      break;
    case 'poll':
      if (p.poll) cardNode = <PollCard key={message.id} title={p.title} question={p.poll.question} options={p.poll.options} />;
      break;
    case 'rating':
      if (p.rating) cardNode = <RatingCard key={message.id} title={p.title} question={p.rating.question} max={p.rating.max} />;
      break;
    case 'form':
      if (p.form) cardNode = <FormCard key={message.id} title={p.title || p.form.title} fields={p.form.fields} submitLabel={p.form.submitLabel} onSend={onSendMessage} />;
      break;
    case 'places':
      if (p.places) cardNode = <PlacesCard title={p.title} places={p.places.places} />;
      break;
    case 'playlist':
      if (p.playlist) cardNode = <PlaylistCard title={p.title} tracks={p.playlist.tracks} />;
      break;
    case 'video':
      if (p.video) cardNode = <VideoCard title={p.title} url={p.video.url} />;
      break;
    case 'diff':
      if (p.diff) cardNode = <DiffCard title={p.title} lines={p.diff.lines} />;
      break;
    case 'quote':
      if (p.quote) cardNode = <QuoteCard title={p.title} text={p.quote.text} author={p.quote.author} source={p.quote.source} />;
      break;
    case 'outline':
      if (p.outline) cardNode = <OutlineCard title={p.title} nodes={p.outline.nodes} />;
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
      cardNode = null;
  }

  if (!cardNode && !scheduledOrnament) return null;

  // No ornament: render the card bare so a card that resolves to null
  // (malformed payload) leaves no empty wrapper behind.
  if (!scheduledOrnament) {
    return <CardErrorBoundary key={message.id}>{cardNode}</CardErrorBoundary>;
  }

  return (
    <div className="flex flex-col items-start">
      {scheduledOrnament}
      <CardErrorBoundary key={message.id}>{cardNode}</CardErrorBoundary>
    </div>
  );
};
