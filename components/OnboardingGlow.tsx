import React from 'react';
import { View } from 'react-native';
import Svg, { Defs, RadialGradient, Rect, Stop } from 'react-native-svg';

/** O brilho é desfocado: desenhá-lo menor e ampliar dá o mesmo resultado com 1/16 da memória. */
const DOWNSCALE = 4;

/**
 * Brilho do topo do onboarding. Esmaece dentro da própria cor até ficar transparente, para que as
 * camadas de etapas vizinhas se misturem sem tom intermediário sujo.
 */
export const OnboardingGlow: React.FC<{ color: string; width: number; height: number }> = ({
  color,
  width,
  height,
}) => {
  const w = width / DOWNSCALE;
  const h = height / DOWNSCALE;
  const id = `onboardingGlow${color.slice(1)}`;
  return (
    <View
      style={{
        width: w,
        height: h,
        // A escala parte do centro: desloca para a camada continuar encostada no topo esquerdo
        left: (width - w) / 2,
        top: (height - h) / 2,
        transform: [{ scale: DOWNSCALE }],
      }}
    >
      {/* Só porcentagens: com medidas fixas, o react-native-svg usa a densidade de quando o app
          abriu e corta o brilho se o tamanho de exibição do Android mudar depois */}
      <Svg width="100%" height="100%">
        <Defs>
          <RadialGradient id={id} cx="50%" cy="0%" rx="95%" ry="100%" gradientUnits="userSpaceOnUse">
            <Stop offset="0%" stopColor={color} stopOpacity="0.72" />
            <Stop offset="25%" stopColor={color} stopOpacity="0.5" />
            <Stop offset="50%" stopColor={color} stopOpacity="0.25" />
            <Stop offset="75%" stopColor={color} stopOpacity="0.07" />
            <Stop offset="100%" stopColor={color} stopOpacity="0" />
          </RadialGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${id})`} />
      </Svg>
    </View>
  );
};
