import React, { useId } from 'react';

type HostToolLinearProps = React.SVGProps<SVGSVGElement>;

const HostToolLinearLinear: React.FC<HostToolLinearProps> = (props) => {
  const gradientId = useId();

  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none" {...props}>
      <path
        d="M20 10V18M28 10V18M16 18H32V24C32 28.4183 28.4183 32 24 32C19.5817 32 16 28.4183 16 24V18ZM24 32V38"
        stroke={`url(#${gradientId})`}
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <defs>
        <linearGradient
          id={gradientId}
          x1="24"
          y1="6"
          x2="24"
          y2="42"
          gradientUnits="userSpaceOnUse"
        >
          <stop stopColor="#E585FF" />
          <stop offset="1" stopColor="#B275FF" />
        </linearGradient>
      </defs>
    </svg>
  );
};

export default HostToolLinearLinear;
