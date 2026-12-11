/**
 * Does a problem speak of something that is drawn and that the figure pipeline can draw?
 * (src/lib/figure/needsFigure.ts)
 *
 * A false "yes" costs the teacher an AI retry that draws nothing useful; a false "no" loses the figure. Both
 * lists below are real kinds of stems from middle-school and first-year high-school problems.
 */
import { describe, expect, it } from 'vitest';
import { needsFigure } from '../src/lib/figure/needsFigure.ts';

const yes = (stem: string) => expect(needsFigure({ stem }), stem).toBe(true);
const no = (stem: string) => expect(needsFigure({ stem }), stem).toBe(false);

describe('needsFigure: something drawn is named', () => {
  it.each([
    '삼각형 ABC에서 $\\overline{AB}=5$, $\\angle C=90^\\circ$일 때 넓이를 구하시오.',
    '$\\triangle ABC$에서 $\\overline{AB}=\\overline{AC}$이고 $\\angle A=40^\\circ$일 때 $\\angle B$의 크기는?',
    '한 변의 길이가 6인 정사각형의 대각선의 길이를 구하시오.',
    '평행사변형 ABCD에서 $\\overline{AD}=8$일 때 $\\overline{BC}$의 길이는?',
    '윗변의 길이가 4, 아랫변의 길이가 10, 높이가 6인 사다리꼴의 넓이를 구하시오.',
    '정육각형의 한 내각의 크기를 구하시오.',
    '$\\square ABCD$가 마름모일 때 $x$의 값을 구하시오.',
  ])('a polygon: %s', yes);

  it.each([
    '원 O의 반지름의 길이가 6일 때 부채꼴 AOB의 넓이를 구하시오.',
    '반지름의 길이가 5인 원의 넓이를 구하시오.',
    '두 원 O, O′이 두 점 A, B에서 만날 때 공통현의 길이를 구하시오.',
    '원에 내접하는 사각형 ABCD에서 $\\angle A=70^\\circ$일 때 $\\angle C$의 크기는?',
    '점 P에서 원 O에 그은 접선의 길이를 구하시오.',
    '중심각의 크기가 $60^\\circ$이고 호의 길이가 $2\\pi$인 부채꼴의 반지름의 길이는?',
    '지름의 길이가 10인 반원의 둘레의 길이를 구하시오.',
  ])('a circle: %s', yes);

  it.each([
    '오른쪽 그림과 같이 두 직선이 만날 때 각 x의 크기를 구하시오.',
    '두 직선 $l$, $m$이 평행할 때 $\\angle x$의 크기를 구하시오.',
    '선분 AB의 중점을 M이라 할 때 $\\overline{AM}$의 길이는?',
    '점 A에서 직선 BC에 내린 수선의 발을 H라 하자.',
    '$l \\parallel m$일 때 엇각의 크기를 구하시오.',
    '$\\overline{AB} \\perp \\overline{CD}$일 때 $x$의 값은?',
    '삼각형 ABC의 외심을 O라 할 때 $\\angle BOC$의 크기를 구하시오.',
    '점 I가 삼각형 ABC의 내심일 때 x의 값을 구하시오.',
    '세 변의 길이가 5, 12, 13일 때 빗변의 길이는?',
    '닮음비가 2:3인 두 도형의 넓이의 비를 구하시오.',
  ])('lines, angles and centres: %s', yes);

  it.each([
    '이차함수 $y=x^2-4x+3$의 그래프의 꼭짓점의 좌표를 구하시오.',
    '좌표평면 위의 두 점 A(1, 2), B(4, 6) 사이의 거리를 구하시오.',
    '일차함수 $y=2x+4$의 그래프와 $x$축, $y$축으로 둘러싸인 도형의 넓이를 구하시오.',
    '포물선 $y=x^2$ 위의 점 P에서의 접선의 기울기를 구하시오.',
    '두 일차함수 $y=x+1$, $y=-2x+7$의 그래프의 교점의 좌표를 구하시오.',
    '함수 $f(x)=x^2-2x$의 그래프가 점 (3, a)를 지날 때 $a$의 값을 구하시오.',
    '반비례 관계 $y=\\dfrac{6}{x}$의 그래프 위의 점 A의 좌표가 (2, 3)이다.',
    '다음 그래프는 시간에 따른 이동 거리를 나타낸 것이다. 속력을 구하시오.',
  ])('the coordinate plane and graphs: %s', yes);

  it.each([
    '밑면의 가로가 3, 세로가 4이고 높이가 5인 직육면체의 겉넓이를 구하시오.',
    '한 모서리의 길이가 4인 정육면체의 부피를 구하시오.',
    '밑면이 정사각형인 사각뿔의 부피를 구하시오.',
    '삼각기둥의 겨냥도에서 모서리 AB와 꼬인 위치에 있는 모서리를 모두 구하시오.',
    '정육면체 ABCD-EFGH에서 모서리 AB와 평행한 모서리의 개수를 구하시오.',
    '원뿔의 전개도에서 부채꼴의 중심각의 크기를 구하시오.',
  ])('a solid with flat faces, or a net: %s', yes);

  it('reads the (가)(나) box and the figure described in words, not only the stem', () => {
    expect(needsFigure({ stem: '다음을 구하시오.', box: { kind: 'conditions', items: ['사각형 ABCD는 평행사변형이다.'] } })).toBe(true);
    expect(needsFigure({ stem: '옳은 것만을 <보기>에서 있는 대로 고른 것은?', box: { kind: 'statements', items: ['$a>0$이다.', '그래프는 $x$축과 두 점에서 만난다.'] } })).toBe(true);
    expect(needsFigure({ stem: '$x$의 값을 구하시오.', figureText: '직각삼각형 ABC, 빗변 AB=13' })).toBe(true);
    expect(needsFigure({ stem: '$x$의 값을 구하시오.', box: { kind: 'conditions', items: ['$x+y=5$', '$x-y=1$'] }, figureText: '' })).toBe(false);
  });

  it('an original figure always counts, whatever the words say', () => {
    expect(needsFigure({ stem: '$2x+3=11$', hasOriginalFigure: true })).toBe(true);
    expect(needsFigure({ stem: '다음 도수분포표에서 평균을 구하시오.', hasOriginalFigure: true })).toBe(true);
    expect(needsFigure({ stem: '', hasOriginalFigure: true })).toBe(true);
  });

  it('a table beside a named shape does not hide the shape', () => {
    yes('오른쪽 그림과 같은 직각삼각형 ABC에서 삼각비의 표를 이용하여 $x$의 값을 구하시오.');
  });
});

describe('needsFigure: nothing to draw, or nothing the pipeline can draw', () => {
  it.each([
    '$2x+3=11$을 만족하는 $x$의 값을 구하시오.',
    '1부터 100까지의 자연수 중 3의 배수의 개수를 구하시오.',
    '$\\sqrt{12}+\\sqrt{27}$을 간단히 하시오.',
    '연립방정식 $x+y=5$, $x-y=1$의 해를 구하시오.',
    '일차함수 $y=2x+1$에서 $x=3$일 때 $y$의 값을 구하시오.',
    '함수 $f(x)=x^2-2x$에 대하여 $f(3)$의 값을 구하시오.',
    '$x^2-5x+6=0$의 두 근의 합을 구하시오.',
    '서로 다른 두 개의 주사위를 동시에 던질 때 나오는 눈의 수의 합이 7일 확률을 구하시오.',
    '정육면체 모양의 주사위를 두 번 던질 때 나오는 눈의 수의 곱이 짝수일 확률은?',
    '$\\sin 30^\\circ + \\cos 60^\\circ$의 값을 구하시오.',
    '어떤 수에 3을 더한 수의 2배가 14일 때 어떤 수를 구하시오.',
  ])('algebra, counting and chance: %s', no);

  it.each([
    '다음 도수분포표에서 평균을 구하시오.',
    '아래 히스토그램에서 도수가 가장 큰 계급의 계급값을 구하시오.',
    '다음 줄기와 잎 그림에서 중앙값을 구하시오.',
    '다음 상자그림에서 사분위수 범위를 구하시오.',
    '오른쪽 표는 학생 5명의 수학 점수를 나타낸 것이다. 평균을 구하시오.',
    '다음 그림은 어느 반 학생들의 키를 조사하여 나타낸 꺾은선그래프이다.',
    '다음 표는 $x$와 $y$ 사이의 관계를 나타낸 것이다. 이 관계를 그래프로 나타내시오.',
    '두 변량 사이의 산점도에서 양의 상관관계가 있는 것을 고르시오.',
    '수직선 위에 $-2$와 $3$을 나타내고 두 점 사이의 거리를 구하시오.',
    '두 집합 A, B를 벤 다이어그램으로 나타내시오.',
    '쌓기나무로 만든 입체도형을 위에서 본 모양을 그리시오.',
  ])('charts, tables and diagrams that stay as words: %s', no);

  it.each([
    '밑면의 반지름의 길이가 3, 높이가 5인 원기둥의 부피를 구하시오.',
    '모선의 길이가 10인 원뿔의 겉넓이를 구하시오.',
    '반지름의 길이가 3인 구의 부피를 구하시오.',
    '직각삼각형을 직선 $l$을 축으로 하여 1회전 시킬 때 생기는 회전체의 부피를 구하시오.',
  ])('round solids: %s', no);

  it.each([
    '십각형의 대각선의 개수를 구하시오.',
    '오각기둥의 모서리의 개수를 $a$, 꼭짓점의 개수를 $b$라 할 때 $a+b$의 값을 구하시오.',
    '내각의 크기의 합이 $1260^\\circ$인 다각형의 변의 개수를 구하시오.',
    '면의 개수가 8인 각뿔의 꼭짓점의 개수를 구하시오.',
  ])('a count that holds for every such shape: %s', no);

  it('a count beside a size is about one figure after all', () => {
    yes('면의 개수가 6인 정육면체의 한 모서리의 길이가 3일 때 겉넓이를 구하시오.');
    yes('한 변의 길이가 2인 정육각형의 대각선의 개수를 구하시오.');
    yes('그림과 같은 오각기둥의 모서리의 개수를 구하시오.');
  });

  it.each([
    ['사과 3개에 1000원일 때 사과 5개의 값은 얼마인가?', '1000원'],
    ['한 개에 $x$원인 연필 5자루의 값이 3500원이다. $x$의 값은?', 'x원'],
    ['정가가 $(x+500)$원인 물건을 20% 할인하여 팔았다.', '(x+500)원'],
    ['5만 원을 형과 동생이 3:2로 나누어 가질 때 형이 갖는 금액은 몇 원인가?', '5만 원, 몇 원'],
    ['사과와 배를 각각 3개씩 샀다. 각 과일의 가격의 합을 구하시오.', '각각, 각 과일'],
    ['집합 A의 원소의 개수를 구하시오.', '원소'],
    ['두 변수 $x$, $y$ 사이의 관계식을 구하시오.', '두 변수'],
    ['두 변량 $x$, $y$의 평균을 각각 구하시오.', '두 변량'],
    ['세 변량의 분산을 구하시오.', '세 변량'],
    ['지원이는 문구점에서 공책을 샀다. 거스름돈을 구하시오.', '지원이'],
    ['미술 시간에 그림을 그리는 데 물감 3통을 썼다. 5장을 그리는 데 필요한 물감은?', '그림을 그리는'],
    ['키가 160 cm인 학생의 그림자의 길이가 2 m일 때 나무의 높이를 구하시오.', '그림자'],
    ['지도에서 두 지점 사이의 직선거리가 3 cm일 때 실제 거리를 구하시오.', '직선거리'],
    ['기온이 $25^\\circ$C에서 $3^\\circ$C 내려갔을 때의 기온을 구하시오.', '25°C'],
    ['지름길로 가면 15분, 돌아가면 20분이 걸린다. 차이는 몇 분인가?', '지름길'],
    ['원주율을 3.14로 계산할 때 $2\\times3.14\\times5$의 값은?', '원주율'],
    ['수직선에서 원점으로부터의 거리가 3인 수를 모두 구하시오.', '수직선은 직선·수직이 아니다'],
    ['발표 순서를 정하는 경우의 수를 구하고, 대표를 뽑는 방법을 표시하시오.', '발표·대표·표시'],
  ])('a word that only looks like a figure word: %s (%s)', (stem) => no(stem));

  it('the same look-alikes beside a real shape do not hide it', () => {
    yes('반지름의 길이가 각각 3, 5인 두 원의 넓이의 합을 구하시오.');
    yes('한 변의 길이가 10 cm인 정사각형 모양의 종이를 1000원에 샀다. 넓이를 구하시오.');
    yes('그래프 위의 점의 좌표를 표시한 그림에서 대표가 되는 점을 고르시오.'); // 좌표·표시·대표 are not a table
    yes('직선 $l$과 수직인 직선의 기울기를 구하시오.');
  });

  it('never throws and is false on nothing', () => {
    for (const q of [{ stem: '' }, { stem: '   ' }, { stem: undefined }, { stem: 5, box: { kind: 'conditions', items: [null, 7] } }, { stem: '삼각형', box: null }, null, undefined] as unknown[]) {
      expect(() => needsFigure(q as { stem: string })).not.toThrow();
    }
    expect(needsFigure({ stem: '' })).toBe(false);
    expect(needsFigure(null as unknown as { stem: string })).toBe(false);
    expect(needsFigure({ stem: '삼각형', box: null })).toBe(true);
  });

  it.each([
    '복소수 $z = 2 + 3i$에 대하여 $z \\bar{z}$의 값을 구하시오.',
    '모평균이 70, 모표준편차가 10인 정규분포에서 크기 25인 표본평균 $\\bar{X}$의 표준편차는?',
    '사건 $A$의 여사건 $A^c$에 대하여 $P(\\overline{A}) = \\frac{2}{5}$일 때 $P(A)$의 값을 구하시오.',
    '한 개에 $a$ 원을 내고 5개를 샀을 때 총 금액을 식으로 나타내시오.',
    '정가가 $(x+500)$ 원의 상품을 10% 할인한 가격을 구하시오.',
    '$\\sin^2 30^\\circ + \\cos^2 30^\\circ$의 값을 구하시오.',
    '$\\sin(-30^\\circ) + \\cos(-60^\\circ)$의 값을 구하시오.',
    '$\\tan(90^\\circ - 30^\\circ)$의 값을 구하시오.',
    '$\\csc 30^\\circ + \\sec 60^\\circ + \\cot 45^\\circ$의 값을 구하시오.',
    '시각 $T$에서의 속도가 $v(T) = 3T^2$일 때 $T=2$에서의 가속도를 구하시오.',
    '각 A, B, C 모둠의 평균 점수가 각각 70, 80, 90일 때 전체 평균을 구하시오.',
    '수직선에서 두 점 $A(-3)$과 $B(5)$의 중점의 좌표를 구하시오.',
    '반지름의 길이가 5인 구에서 중심으로부터 거리가 3인 평면으로 자른 단면의 넓이를 구하시오.',
    '구 모양의 쇠공의 반지름이 3일 때 부피를 구하시오.',
    '좌표공간에서 구 $(x-1)^2+(y-2)^2+(z-3)^2=9$의 반지름을 구하시오.',
    '기온이 $25^\\circ$F에서 $5^\\circ$F 올라갔을 때의 기온을 구하시오.',
    '서로 다른 그림 카드 5장 중에서 2장을 뽑아 일렬로 나열하는 경우의 수는?',
  ])('audit false positives fixed (P1-4~9, P2-3): %s', no);

  it('real segments and circles still return true beside the narrowed rules', () => {
    yes('$\\overline{\\mathrm{AB}} = 5$일 때 선분의 길이를 구하시오.');
    yes('(가) 원 O의 반지름의 길이가 5일 때 넓이를 구하시오.');
    yes('두 각 A, B의 크기가 같을 때 각 A의 크기를 구하시오.');
  });
});
