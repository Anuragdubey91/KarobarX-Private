import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Svg, { Line, Rect, Text as SvgText } from 'react-native-svg';
import { formatCompactMoney } from '@/features/finance/money';
import { useAppTheme } from '@/hooks/useAppTheme';

interface SalesChartProps {
  data: { label: string; amount: number }[];
  currency?: string;
}

export function SalesChart({ data, currency = 'INR' }: SalesChartProps) {
  const { colors } = useAppTheme();

  if (data.length === 0) {
    return (
      <View style={styles.empty}>
        <Text style={{ color: colors.textMuted, fontSize: 13 }}>No sales recorded yet</Text>
      </View>
    );
  }

  const maxVal = Math.max(100, ...data.map((d) => d.amount));
  const chartWidth = 310;
  const chartHeight = 148;
  const paddingTop = 18;
  const paddingBottom = 26;
  const plotHeight = chartHeight - paddingTop - paddingBottom;
  const barSlot = chartWidth / data.length;
  const barWidth = Math.min(26, barSlot * 0.56);

  return (
    <View style={styles.wrapper}>
      <Svg width="100%" height={chartHeight} viewBox={`0 0 ${chartWidth} ${chartHeight}`}>
        {/* Subtle horizontal baseline and mid-line */}
        <Line
          x1={0}
          y1={paddingTop + plotHeight * 0.5}
          x2={chartWidth}
          y2={paddingTop + plotHeight * 0.5}
          stroke={colors.border}
          strokeDasharray="3 3"
          strokeWidth={1}
        />
        <Line
          x1={0}
          y1={paddingTop + plotHeight}
          x2={chartWidth}
          y2={paddingTop + plotHeight}
          stroke={colors.borderStrong}
          strokeWidth={1}
        />

        {data.map((point, idx) => {
          const ratio = point.amount / maxVal;
          const barHeight = Math.max(point.amount > 0 ? 5 : 2, ratio * plotHeight);
          const x = idx * barSlot + (barSlot - barWidth) / 2;
          const y = paddingTop + plotHeight - barHeight;
          const isToday = idx === data.length - 1;

          return (
            <React.Fragment key={`${point.label}-${idx}`}>
              <Rect
                x={x}
                y={y}
                width={barWidth}
                height={barHeight}
                rx={4}
                fill={
                  point.amount === 0
                    ? colors.surfaceMuted
                    : isToday
                      ? colors.primary
                      : colors.info
                }
                opacity={point.amount === 0 ? 1 : isToday ? 1 : 0.72}
              />
              {point.amount > 0 ? (
                <SvgText
                  x={x + barWidth / 2}
                  y={Math.max(10, y - 5)}
                  fontSize="9"
                  fontWeight="600"
                  fill={colors.textSecondary}
                  textAnchor="middle"
                >
                  {formatCompactMoney(point.amount, currency)}
                </SvgText>
              ) : null}
              <SvgText
                x={x + barWidth / 2}
                y={chartHeight - 6}
                fontSize="10"
                fontWeight={isToday ? '700' : '500'}
                fill={isToday ? colors.textPrimary : colors.textMuted}
                textAnchor="middle"
              >
                {point.label}
              </SvgText>
            </React.Fragment>
          );
        })}
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    width: '100%',
    alignItems: 'center',
  },
  empty: {
    height: 120,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
